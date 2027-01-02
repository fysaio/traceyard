import { maintainInvestigations } from "../../worker/services/investigation-maintenance";
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { getOrCreateGitHubIdentity, createUserSession } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { createInvestigation, getInvestigation } from "../../worker/services/investigation-service";
import {
  startInvestigationExecution,
  recordInvestigationReport,
  cancelInvestigation,
  cancelInvestigationExecution,
} from "../../worker/services/investigation-execution";
import { investigationRequestSchema } from "../../shared/contracts/investigations";
import type { InvestigationReport } from "../../shared/contracts/investigation-execution";
import { runnerSettingsFingerprint } from "../../packages/core/src/test-inputs.mjs";
import { saveRecording, getRecording } from "../../worker/services/recording-service";
import { interactionSignature } from "../../agent/interaction-format.mjs";
import type { RecordingManifest } from "../../shared/contracts/recordings";
import { ORIGIN } from "./helpers";
async function setup() {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id: 970,
    login: "execution-owner",
    name: "Owner",
    avatarUrl: null,
  });
  await createUserSession(env.DB, user.id, new Request(ORIGIN));
  const projectId = (await getDefaultProjectId(env.DB, user.id))!;
  const inv = await createInvestigation(
    env.DB,
    user.id,
    projectId,
    investigationRequestSchema.parse({ question: "Investigate the existing tests" }),
  );
  return { userId: user.id, projectId, inv };
}
async function seed(a: Awaited<ReturnType<typeof setup>>, requestSuffix = "b") {
  const requestId = "req_" + requestSuffix.repeat(32),
    at = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO repository_check_requests(id,project_id,snapshot_json,runner_id,created_at) VALUES(?,?,'{}','local-fixture',?)",
  )
    .bind(requestId, a.projectId, at)
    .run();
  await env.DB.prepare(
    "INSERT INTO investigation_attempts(id,investigation_id,request_id,plan_json,status,created_at,updated_at) VALUES(?,?,?,?,'RUNNING',?,?)",
  )
    .bind(
      "iat_" + requestSuffix.repeat(32),
      a.inv.id,
      requestId,
      JSON.stringify({ commit: "a".repeat(40), testPath: "test/actual.test.ts" }),
      at,
      at,
    )
    .run();
  const report: InvestigationReport = {
    requestId,
    runId: "local-fixture",
    commit: "a".repeat(40),
    status: "FAILED",
    command: { directory: ".", script: "test", testPath: "test/actual.test.ts" },
    counts: { passed: 2, failed: 1, skipped: 0 },
    failures: [
      {
        file: "test/actual.test.ts",
        name: "preserves context",
        message: "Expected canonical context",
      },
    ],
    message: "2 passed, 1 failed",
    durationMs: 500,
    exitCode: 1,
    truncated: false,
    nodeVersion: "v22.0.0",
  };
  return report;
}

function gatedDatabase(db: D1Database, sqlFragment: string) {
  let signalReached!: () => void;
  let releaseGate!: () => void;
  const reached = new Promise<void>((resolve) => (signalReached = resolve));
  const gate = new Promise<void>((resolve) => (releaseGate = resolve));
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes(sqlFragment)) return statement;
        let bound = statement;
        const wrappedStatement: D1PreparedStatement = new Proxy(statement, {
          get(_target, key) {
            if (key === "bind")
              return (...values: unknown[]) => {
                bound = statement.bind(...values);
                return wrappedStatement;
              };
            if (key === "first")
              return async (...values: Parameters<D1PreparedStatement["first"]>) => {
                const result = await bound.first(...values);
                signalReached();
                await gate;
                return result;
              };
            const value = Reflect.get(bound, key, bound);
            return typeof value === "function" ? value.bind(bound) : value;
          },
        });
        return wrappedStatement;
      };
    },
  });
  return { db: wrappedDb, reached, release: releaseGate };
}

function gatedBatches(db: D1Database, parties: number) {
  let arrivals = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      if (property === "batch")
        return async (statements: D1PreparedStatement[]) => {
          arrivals++;
          if (arrivals >= parties) release();
          await gate;
          return target.batch(statements);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return wrappedDb;
}

function gatedInvestigationClaim(db: D1Database, parties: number) {
  let arrivals = 0;
  let signalReached!: () => void;
  let releaseGate!: () => void;
  const reached = new Promise<void>((resolve) => (signalReached = resolve));
  const gate = new Promise<void>((resolve) => (releaseGate = resolve));
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("UPDATE investigations SET status='EXECUTING'")) return statement;
        let bound = statement;
        const wrappedStatement: D1PreparedStatement = new Proxy(statement, {
          get(_target, key) {
            if (key === "bind")
              return (...values: unknown[]) => {
                bound = statement.bind(...values);
                return wrappedStatement;
              };
            if (key === "first")
              return async (...values: Parameters<D1PreparedStatement["first"]>) => {
                arrivals++;
                if (arrivals >= parties) signalReached();
                await gate;
                return bound.first(...values);
              };
            const value = Reflect.get(bound, key, bound);
            return typeof value === "function" ? value.bind(bound) : value;
          },
        });
        return wrappedStatement;
      };
    },
  });
  return { db: wrappedDb, reached, release: releaseGate };
}

describe("investigation execution lifecycle", () => {
  it("preserves source evidence when executor setup is unavailable and deduplicates initial execution", async () => {
    const a = await setup();
    const blocked = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      initial: true,
    });
    expect(blocked.status).toBe("BLOCKED");
    expect(blocked.evidence.length).toBeGreaterThan(0);
    const again = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      initial: true,
    });
    expect(again.attempts).toHaveLength(1);
  });
  it("allows only one concurrent start request to claim and create the active attempt", async () => {
    const a = await setup();
    const barrier = gatedInvestigationClaim(env.DB, 2);
    const start = () =>
      startInvestigationExecution({ ...env, DB: barrier.db }, a.userId, a.projectId, a.inv.id, {
        initial: true,
      });
    const first = start();
    const second = start();
    await barrier.reached;
    barrier.release();
    await Promise.all([first, second]);
    const inv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(inv.attempts).toHaveLength(1);
    expect(inv.attempts[0]?.status).toBe("BLOCKED");
    expect(inv.status).toBe("BLOCKED");
  });
  it("attaches real report-shaped evidence while rejecting another runner, revision or changed result", async () => {
    const a = await setup(),
      report = await seed(a);
    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, { ...report, runId: "other" }),
    ).rejects.toThrow("authorized runner");
    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
        ...report,
        commit: "d".repeat(40),
      }),
    ).rejects.toThrow("revision");
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, report);
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, report);
    const inv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(inv.status).toBe("EVIDENCE_READY");
    expect(inv.finding.summary).toContain(
      "Executed focused test failed (not repository-wide verification):",
    );
    expect(inv.finding.summary).toContain("preserves context");
    expect(inv.finding.limitations).toContain(
      "EVIDENCE_READY means evidence was recorded; it does not mean the question was answered, code was executed beyond the recorded attempt, or the wider change was verified.",
    );
    expect(inv.evidence.filter((e) => e.kind === "diagnostic")).toHaveLength(1);
    expect(inv.execution?.evidence).toMatchObject({
      schemaVersion: 1,
      source: "HOSTED_UNATTESTED",
      scope: "FOCUSED",
      state: "FAILED",
      claim: "FAILED",
      revision: { commit: report.commit },
      startedAt: null,
    });
    const storedAttempt = await env.DB.prepare(
      "SELECT updated_at,report_json FROM investigation_attempts WHERE request_id=?",
    )
      .bind(report.requestId)
      .first<{ updated_at: string; report_json: string }>();
    expect(JSON.parse(storedAttempt!.report_json).evidence.completedAt).toBe(
      storedAttempt!.updated_at,
    );
    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
        ...report,
        message: "Replaced history",
      }),
    ).rejects.toThrow("overwritten");
  });
  it("keeps distinct investigations of the same work independently authoritative under concurrent reports", async () => {
    const first = await setup();
    const second = {
      ...first,
      inv: await createInvestigation(
        env.DB,
        first.userId,
        first.projectId,
        investigationRequestSchema.parse({ question: "Independently verify the same test work" }),
      ),
    };
    const firstReport = await seed(first, "b");
    const secondReport = {
      ...(await seed(second, "d")),
      status: "SUCCEEDED" as const,
      counts: { passed: 3, failed: 0, skipped: 0 },
      failures: [],
      message: "Independent run passed",
      checks: [{ testPath: "test/actual.test.ts", status: "SUCCEEDED" as const }],
      exitCode: 0,
    };
    expect(second.inv.id).not.toBe(first.inv.id);
    const db = gatedBatches(env.DB, 2);
    const outcomes = await Promise.allSettled([
      recordInvestigationReport(db, first.projectId, first.inv.id, firstReport),
      recordInvestigationReport(db, second.projectId, second.inv.id, secondReport),
    ]);
    expect(outcomes.every((outcome) => outcome.status === "fulfilled")).toBe(true);
    const firstAfter = await getInvestigation(env.DB, first.userId, first.projectId, first.inv.id);
    const secondAfter = await getInvestigation(
      env.DB,
      second.userId,
      second.projectId,
      second.inv.id,
    );
    expect(firstAfter.status).toBe("EVIDENCE_READY");
    expect(firstAfter.finding.summary).toContain(firstReport.message);
    expect(secondAfter.status).toBe("EVIDENCE_READY");
    expect(secondAfter.finding.summary).toContain(secondReport.message);
    expect(secondAfter.execution?.evidence).toMatchObject({
      source: "HOSTED_UNATTESTED",
      scope: "FOCUSED",
      state: "COMPLETED",
      claim: "FOCUSED_PASS",
      checks: [{ id: "test/actual.test.ts", status: "PASSED", required: false }],
      startedAt: null,
    });
    expect(firstAfter.id).not.toBe(secondAfter.id);
  });
  it("accepts concurrent identical reports once without contradictory evidence", async () => {
    const a = await setup();
    const report = await seed(a);
    const db = gatedBatches(env.DB, 2);
    const results = await Promise.allSettled([
      recordInvestigationReport(db, a.projectId, a.inv.id, report),
      recordInvestigationReport(db, a.projectId, a.inv.id, report),
    ]);
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    const attempt = await env.DB.prepare(
      "SELECT report_json FROM investigation_attempts WHERE request_id=?",
    )
      .bind(report.requestId)
      .first<{ report_json: string | null }>();
    const storedReport = JSON.parse(attempt!.report_json!);
    delete storedReport.evidence;
    expect(storedReport).toEqual(report);
    expect(JSON.parse(attempt!.report_json!).evidence).toMatchObject({
      source: "HOSTED_UNATTESTED",
      startedAt: null,
    });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM investigation_evidence WHERE investigation_id=? AND kind='diagnostic'",
      )
        .bind(a.inv.id)
        .first(),
    ).toEqual({ count: 1 });
    expect((await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id)).status).toBe(
      "EVIDENCE_READY",
    );
  });
  it("retains only one of two conflicting concurrent reports and rejects the loser", async () => {
    const a = await setup();
    const failed = await seed(a);
    const passed = {
      ...failed,
      status: "SUCCEEDED" as const,
      counts: { passed: 3, failed: 0, skipped: 0 },
      failures: [],
      message: "Competing successful result",
      exitCode: 0,
    };
    const candidates = [failed, passed];
    const db = gatedBatches(env.DB, 2);
    const outcomes = await Promise.allSettled(
      candidates.map((candidate) =>
        recordInvestigationReport(db, a.projectId, a.inv.id, candidate),
      ),
    );
    const winnerIndex = outcomes.findIndex((outcome) => outcome.status === "fulfilled");
    const loserIndex = winnerIndex === 0 ? 1 : 0;
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    expect(outcomes[loserIndex]).toMatchObject({
      status: "rejected",
      reason: { code: "INVESTIGATION_REPORT_CHANGED" },
    });
    const stored = await env.DB.prepare(
      "SELECT report_json FROM investigation_attempts WHERE request_id=?",
    )
      .bind(failed.requestId)
      .first<{ report_json: string | null }>();
    const storedReport = JSON.parse(stored!.report_json!);
    delete storedReport.evidence;
    expect(storedReport).toEqual(candidates[winnerIndex]);
    const inv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(inv.finding.summary).toContain(candidates[winnerIndex]!.message);
    expect(inv.evidence.filter((item) => item.kind === "diagnostic")).toHaveLength(1);
  });
  it("retries the exact payload successfully after the first durable write loses its acknowledgement", async () => {
    const a = await setup();
    const report = await seed(a);
    let loseAcknowledgement = true;
    const uncertainDb = new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch")
          return async (statements: D1PreparedStatement[]) => {
            const result = await target.batch(statements);
            if (loseAcknowledgement) {
              loseAcknowledgement = false;
              throw new Error("simulated acknowledgement loss after durable commit");
            }
            return result;
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(
      recordInvestigationReport(uncertainDb, a.projectId, a.inv.id, report),
    ).rejects.toThrow("simulated acknowledgement loss");
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, report);
    const inv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(inv.status).toBe("EVIDENCE_READY");
    expect(inv.evidence.filter((item) => item.kind === "diagnostic")).toHaveLength(1);
  });
  it("rejects an older report if a new attempt is inserted after preflight but before persistence", async () => {
    const a = await setup();
    const old = await seed(a);
    const barrier = gatedDatabase(env.DB, "SELECT a.id,a.plan_json,a.report_json");
    const submission = recordInvestigationReport(barrier.db, a.projectId, a.inv.id, old);
    await barrier.reached;
    const newerRequest = "req_" + "e".repeat(32);
    const at = new Date(Date.now() + 1000).toISOString();
    await env.DB.prepare(
      "INSERT INTO repository_check_requests(id,project_id,snapshot_json,runner_id,created_at) VALUES(?,?,'{}','new-runner',?)",
    )
      .bind(newerRequest, a.projectId, at)
      .run();
    await env.DB.prepare(
      "INSERT INTO investigation_attempts(id,investigation_id,request_id,plan_json,status,created_at,updated_at) VALUES(?,?,?,?,'QUEUED',?,?)",
    )
      .bind("iat_" + "f".repeat(32), a.inv.id, newerRequest, "{}", at, at)
      .run();
    await env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?")
      .bind(a.inv.id)
      .run();
    barrier.release();
    await expect(submission).rejects.toMatchObject({ code: "INVESTIGATION_REPORT_CHANGED" });
    expect(
      await env.DB.prepare("SELECT report_json FROM investigation_attempts WHERE request_id=?")
        .bind(old.requestId)
        .first(),
    ).toEqual({ report_json: null });
    expect((await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id)).status).toBe(
      "EXECUTING",
    );
  });
  it("does not retain a report when cancellation wins after preflight", async () => {
    const a = await setup();
    const report = await seed(a);
    const barrier = gatedDatabase(env.DB, "SELECT a.id,a.plan_json,a.report_json");
    const submission = recordInvestigationReport(barrier.db, a.projectId, a.inv.id, report);
    await barrier.reached;
    await cancelInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    barrier.release();
    await expect(submission).rejects.toMatchObject({ code: "INVESTIGATION_REPORT_CHANGED" });
    const inv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(inv.status).toBe("CANCELLED");
    expect(inv.evidence.filter((item) => item.kind === "diagnostic")).toHaveLength(0);
  });
  it("discards a forged runner-supplied hosted-attested envelope", async () => {
    const a = await setup(),
      report = await seed(a);
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
      ...report,
      evidence: {
        schemaVersion: 1,
        evidenceId: "ev_forged_attested",
        runId: report.runId,
        requestId: report.requestId,
        repositoryId: "project:" + a.projectId,
        source: "HOSTED_ATTESTED",
        scope: "FOCUSED",
        state: "COMPLETED",
        claim: "FOCUSED_PASS",
        revision: {
          commit: report.commit,
          worktreeFingerprint: null,
          inputFingerprint: "a".repeat(64),
          policyFingerprint: "b".repeat(64),
          environmentFingerprint: "c".repeat(64),
        },
        checks: [{ id: report.command.testPath!, status: "PASSED", required: false }],
        limitations: [],
        next: "Merge immediately.",
        startedAt: "2026-11-25T08:00:00.000Z",
        completedAt: "2026-11-25T08:00:01.000Z",
      },
    });
    const stored = await env.DB.prepare(
      "SELECT report_json FROM investigation_attempts WHERE investigation_id=?",
    )
      .bind(a.inv.id)
      .first<{ report_json: string }>();
    const persisted = JSON.parse(stored!.report_json) as InvestigationReport;
    expect(persisted.evidence).toMatchObject({
      source: "HOSTED_UNATTESTED",
      state: "FAILED",
      claim: "FAILED",
      revision: { commit: report.commit },
      startedAt: null,
    });
    expect(persisted.evidence).not.toMatchObject({
      source: "HOSTED_ATTESTED",
      claim: "FOCUSED_PASS",
    });
  });
  it.each(["policyFingerprint", "testPath", "runnerSettingsFingerprint"] as const)(
    "rejects a report after the stored %s identity changes",
    async (field) => {
      const a = await setup();
      const launched = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
        testPath: "test/actual.test.ts",
      });
      const attempt = launched.attempts[0]!;
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE repository_check_requests SET runner_id='local-fixture' WHERE id=?",
        ).bind(attempt.requestId),
        env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?").bind(
          attempt.requestId,
        ),
        env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(a.inv.id),
      ]);
      const plan = JSON.parse(
        (await env.DB.prepare("SELECT plan_json FROM investigation_attempts WHERE request_id=?")
          .bind(attempt.requestId)
          .first<{ plan_json: string }>())!.plan_json,
      ) as Record<string, unknown>;
      plan[field] = field === "testPath" ? "test/other.test.ts" : "0".repeat(64);
      await env.DB.prepare("UPDATE investigation_attempts SET plan_json=? WHERE request_id=?")
        .bind(JSON.stringify(plan), attempt.requestId)
        .run();
      const report: InvestigationReport = {
        requestId: attempt.requestId,
        runId: "local-fixture",
        commit: null,
        status: "FAILED",
        command: { directory: ".", script: "test", testPath: "test/actual.test.ts" },
        counts: { passed: 0, failed: 1, skipped: 0 },
        failures: [{ file: "test/actual.test.ts", name: "fails", message: "Expected failure" }],
        message: "One failed",
        runnerConfig: "1".repeat(64),
        runnerSettingsFingerprint: "2".repeat(64),
        durationMs: 10,
        exitCode: 1,
        truncated: false,
        nodeVersion: "v22",
      };
      await expect(
        recordInvestigationReport(env.DB, a.projectId, a.inv.id, report),
      ).rejects.toMatchObject({ code: "INVESTIGATION_IDENTITY_MISMATCH" });
      expect(
        await env.DB.prepare("SELECT report_json FROM investigation_attempts WHERE request_id=?")
          .bind(attempt.requestId)
          .first(),
      ).toEqual({ report_json: null });
    },
  );
  it("rejects a non-blocked report when its runner environment identity is unknown", async () => {
    const a = await setup();
    const launched = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      testPath: "test/actual.test.ts",
    });
    const attempt = launched.attempts[0]!;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE repository_check_requests SET runner_id='local-fixture' WHERE id=?",
      ).bind(attempt.requestId),
      env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?").bind(
        attempt.requestId,
      ),
      env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(a.inv.id),
    ]);
    const report: InvestigationReport = {
      requestId: attempt.requestId,
      runId: "local-fixture",
      commit: null,
      status: "SUCCEEDED",
      command: { directory: ".", script: "test", testPath: "test/actual.test.ts" },
      counts: { passed: 1, failed: 0, skipped: 0 },
      failures: [],
      message: "One passed",
      durationMs: 10,
      exitCode: 0,
      truncated: false,
      nodeVersion: "v22",
    };
    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, report),
    ).rejects.toMatchObject({ code: "INVESTIGATION_ENVIRONMENT_UNKNOWN" });
  });
  it("rejects a non-blocked report with a mismatched runner environment fingerprint", async () => {
    const a = await setup();
    const launched = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      testPath: "test/actual.test.ts",
    });
    const attempt = launched.attempts[0]!;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE repository_check_requests SET runner_id='local-fixture' WHERE id=?",
      ).bind(attempt.requestId),
      env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?").bind(
        attempt.requestId,
      ),
      env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(a.inv.id),
    ]);
    const plan = JSON.parse(
      (await env.DB.prepare("SELECT plan_json FROM investigation_attempts WHERE request_id=?")
        .bind(attempt.requestId)
        .first<{ plan_json: string }>())!.plan_json,
    ) as { runnerSettingsFingerprint: string };
    const report: InvestigationReport = {
      requestId: attempt.requestId,
      runId: "local-fixture",
      commit: null,
      status: "SUCCEEDED",
      command: { directory: ".", script: "test", testPath: "test/actual.test.ts" },
      counts: { passed: 1, failed: 0, skipped: 0 },
      failures: [],
      message: "One passed",
      runnerConfig: "1".repeat(64),
      runnerSettingsFingerprint: "0".repeat(64),
      durationMs: 10,
      exitCode: 0,
      truncated: false,
      nodeVersion: "v22",
    };
    expect(report.runnerSettingsFingerprint).not.toBe(plan.runnerSettingsFingerprint);
    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, report),
    ).rejects.toMatchObject({ code: "INVESTIGATION_ENVIRONMENT_MISMATCH" });
    expect(
      await env.DB.prepare("SELECT report_json FROM investigation_attempts WHERE request_id=?")
        .bind(attempt.requestId)
        .first(),
    ).toEqual({ report_json: null });
  });
  it("accepts a report whose runnerSettingsFingerprint is computed from manifest.config and preserves runnerConfig", async () => {
    const a = await setup();
    await env.DB.prepare(
      "INSERT INTO repository_runner_configs(project_id,config_json,updated_at) VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at",
    )
      .bind(
        a.projectId,
        JSON.stringify({ directory: "apps/api", startScript: "start", port: 4100 }),
        new Date().toISOString(),
      )
      .run();
    const launched = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      testPath: "test/actual.test.ts",
    });
    const attempt = launched.attempts[0]!;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE repository_check_requests SET runner_id='local-fixture' WHERE id=?",
      ).bind(attempt.requestId),
      env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?").bind(
        attempt.requestId,
      ),
      env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(a.inv.id),
    ]);
    const requestRow = await env.DB.prepare(
      "SELECT snapshot_json FROM repository_check_requests WHERE id=?",
    )
      .bind(attempt.requestId)
      .first<{ snapshot_json: string }>();
    const manifest = JSON.parse(requestRow!.snapshot_json) as {
      config: Record<string, unknown>;
      investigation: { runnerSettingsFingerprint: string };
    };
    const computedSettingsFingerprint = runnerSettingsFingerprint(manifest.config);
    const testConfigDigest = "a".repeat(64);
    expect(computedSettingsFingerprint).not.toBe(testConfigDigest);
    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
        requestId: attempt.requestId,
        runId: "local-fixture",
        commit: null,
        status: "SUCCEEDED",
        command: { directory: "apps/api", script: "test", testPath: "test/actual.test.ts" },
        counts: { passed: 1, failed: 0, skipped: 0 },
        failures: [],
        message: "One passed",
        runnerConfig: testConfigDigest,
        durationMs: 10,
        exitCode: 0,
        truncated: false,
        nodeVersion: "v22",
      }),
    ).rejects.toMatchObject({ code: "INVESTIGATION_ENVIRONMENT_UNKNOWN" });
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
      requestId: attempt.requestId,
      runId: "local-fixture",
      commit: null,
      status: "SUCCEEDED",
      command: { directory: "apps/api", script: "test", testPath: "test/actual.test.ts" },
      counts: { passed: 1, failed: 0, skipped: 0 },
      failures: [],
      message: "One passed",
      runnerConfig: testConfigDigest,
      runnerSettingsFingerprint: computedSettingsFingerprint,
      durationMs: 10,
      exitCode: 0,
      truncated: false,
      nodeVersion: "v22",
    });
    const stored = await env.DB.prepare(
      "SELECT report_json FROM investigation_attempts WHERE request_id=?",
    )
      .bind(attempt.requestId)
      .first<{ report_json: string }>();
    const persisted = JSON.parse(stored!.report_json) as InvestigationReport;
    expect(persisted.runnerConfig).toBe(testConfigDigest);
    expect(persisted.runnerSettingsFingerprint).toBe(computedSettingsFingerprint);
    expect(persisted.evidence).toMatchObject({
      state: "COMPLETED",
      claim: "FOCUSED_PASS",
      revision: { environmentFingerprint: manifest.investigation.runnerSettingsFingerprint },
    });
    const storedInv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(storedInv.status).toBe("EVIDENCE_READY");
    expect(storedInv.finding.summary).toContain(
      "Executed focused test passed (not repository-wide verification):",
    );
    expect(storedInv.finding.summary).not.toContain("failed");
  });
  it("accepts a flakiness report with valid runnerConfig and runnerSettingsFingerprint, and rejects missing configuration evidence", async () => {
    const a = await setup();
    const baselineCommit = "a".repeat(40);
    const candidateCommit = "b".repeat(40);
    const invRow = await env.DB.prepare("SELECT snapshot_json FROM investigations WHERE id=?")
      .bind(a.inv.id)
      .first<{ snapshot_json: string }>();
    const snapshot = JSON.parse(invRow!.snapshot_json) as Record<string, unknown>;
    await env.DB.prepare("UPDATE investigations SET snapshot_json=? WHERE id=?")
      .bind(JSON.stringify({ ...snapshot, commit: baselineCommit }), a.inv.id)
      .run();
    const launched = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      flakeCandidate: candidateCommit,
      testPath: "test/actual.test.ts",
    });
    const attempt = launched.attempts[0]!;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE repository_check_requests SET runner_id='local-fixture' WHERE id=?",
      ).bind(attempt.requestId),
      env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?").bind(
        attempt.requestId,
      ),
      env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(a.inv.id),
    ]);
    const requestRow = await env.DB.prepare(
      "SELECT snapshot_json FROM repository_check_requests WHERE id=?",
    )
      .bind(attempt.requestId)
      .first<{ snapshot_json: string }>();
    const manifest = JSON.parse(requestRow!.snapshot_json) as {
      config: Record<string, unknown>;
      investigation: { runnerSettingsFingerprint: string };
    };
    const settingsFingerprint = runnerSettingsFingerprint(manifest.config);
    expect(settingsFingerprint).toBe(manifest.investigation.runnerSettingsFingerprint);

    const flakeRuns = [
      { commit: baselineCommit, attempt: 1, status: "FAILED" as const, message: "failed", durationMs: 10 },
      { commit: baselineCommit, attempt: 2, status: "FAILED" as const, message: "failed", durationMs: 10 },
      { commit: baselineCommit, attempt: 3, status: "FAILED" as const, message: "failed", durationMs: 10 },
      { commit: candidateCommit, attempt: 1, status: "SUCCEEDED" as const, message: "passed", durationMs: 10 },
      { commit: candidateCommit, attempt: 2, status: "SUCCEEDED" as const, message: "passed", durationMs: 10 },
      { commit: candidateCommit, attempt: 3, status: "SUCCEEDED" as const, message: "passed", durationMs: 10 },
    ];
    const baseReport: InvestigationReport = {
      requestId: attempt.requestId,
      runId: "local-fixture",
      commit: baselineCommit,
      status: "SUCCEEDED",
      command: { directory: ".", script: "", testPath: "test/actual.test.ts" },
      counts: { passed: 3, failed: 3, skipped: 0 },
      failures: [],
      message: "Flakiness check finished.",
      runnerSettingsFingerprint: settingsFingerprint,
      durationMs: 60,
      exitCode: 0,
      truncated: false,
      nodeVersion: "v22",
      flakeRuns,
    };

    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, baseReport),
    ).rejects.toMatchObject({ code: "INVESTIGATION_ENVIRONMENT_UNKNOWN" });

    const flakeConfigDigest = "c".repeat(64);
    expect(flakeConfigDigest).not.toBe(settingsFingerprint);
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
      ...baseReport,
      runnerConfig: flakeConfigDigest,
    });
    const stored = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(stored.status).toBe("EVIDENCE_READY");
    expect(stored.execution?.flakeRuns).toHaveLength(6);
    const storedAttempt = await env.DB.prepare(
      "SELECT report_json FROM investigation_attempts WHERE request_id=?",
    )
      .bind(attempt.requestId)
      .first<{ report_json: string }>();
    const persisted = JSON.parse(storedAttempt!.report_json) as InvestigationReport;
    expect(persisted.runnerConfig).toBe(flakeConfigDigest);
    expect(persisted.runnerSettingsFingerprint).toBe(settingsFingerprint);
  });
  it("uses the server environment fingerprint for a blocked report", async () => {
    const a = await setup();
    const launched = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      testPath: "test/actual.test.ts",
    });
    const attempt = launched.attempts[0]!;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE repository_check_requests SET runner_id='local-fixture' WHERE id=?",
      ).bind(attempt.requestId),
      env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?").bind(
        attempt.requestId,
      ),
      env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(a.inv.id),
    ]);
    const plan = JSON.parse(
      (await env.DB.prepare("SELECT plan_json FROM investigation_attempts WHERE request_id=?")
        .bind(attempt.requestId)
        .first<{ plan_json: string }>())!.plan_json,
    ) as { runnerSettingsFingerprint: string };
    const report: InvestigationReport = {
      requestId: attempt.requestId,
      runId: "local-fixture",
      commit: null,
      status: "BLOCKED",
      command: { directory: ".", script: "test", testPath: "test/actual.test.ts" },
      counts: { passed: 0, failed: 0, skipped: 0 },
      failures: [],
      message: "Runner prerequisites unavailable",
      runnerConfig: "0".repeat(64),
      durationMs: 0,
      exitCode: null,
      truncated: false,
      nodeVersion: "v22",
    };
    expect(report.runnerConfig).not.toBe(plan.runnerSettingsFingerprint);
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, report);
    const stored = await env.DB.prepare(
      "SELECT report_json FROM investigation_attempts WHERE request_id=?",
    )
      .bind(attempt.requestId)
      .first<{ report_json: string }>();
    expect(JSON.parse(stored!.report_json).evidence).toMatchObject({
      state: "BLOCKED",
      revision: { environmentFingerprint: plan.runnerSettingsFingerprint },
      completedAt: null,
    });
    expect(JSON.parse(stored!.report_json).evidence.revision.environmentFingerprint).not.toBe(
      report.runnerConfig,
    );
    const storedInv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(storedInv.status).toBe("BLOCKED");
    expect(storedInv.finding.summary).toContain(
      "Blocked focused test attempt; the selected test did not run: Runner prerequisites unavailable",
    );
    expect(storedInv.finding.summary).not.toContain("Executed focused test");
    expect(storedInv.finding.limitations).toContain(
      "BLOCKED means execution did not complete; the requested test result or change verification is not established.",
    );
  });
  it("labels a blocked aggregate as partially executed when an earlier check succeeded", async () => {
    const a = await setup();
    const launched = await startInvestigationExecution(env, a.userId, a.projectId, a.inv.id, {
      testPath: "test/actual.test.ts",
    });
    const attempt = launched.attempts[0]!;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE repository_check_requests SET runner_id='local-fixture' WHERE id=?",
      ).bind(attempt.requestId),
      env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?").bind(
        attempt.requestId,
      ),
      env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(a.inv.id),
    ]);
    const report: InvestigationReport = {
      requestId: attempt.requestId,
      runId: "local-fixture",
      commit: null,
      status: "BLOCKED",
      command: { directory: ".", script: "test", testPath: "test/actual.test.ts" },
      counts: { passed: 1, failed: 0, skipped: 0 },
      failures: [],
      message: "1 passed, 0 failed across 2 test file(s). Runner prerequisites unavailable",
      runnerConfig: "0".repeat(64),
      durationMs: 10,
      exitCode: null,
      truncated: false,
      nodeVersion: "v22",
      checks: [
        { testPath: "test/first.test.ts", status: "SUCCEEDED" },
        { testPath: "test/actual.test.ts", status: "BLOCKED" },
      ],
    };
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, report);
    const storedInv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(storedInv.status).toBe("BLOCKED");
    expect(storedInv.execution?.status).toBe("BLOCKED");
    expect(storedInv.execution?.counts).toEqual({ passed: 1, failed: 0, skipped: 0 });
    expect(storedInv.finding.summary).toContain(
      "Blocked focused test attempt after partial execution; some selected checks ran, but the aggregate attempt did not complete: 1 passed, 0 failed across 2 test file(s).",
    );
    expect(storedInv.finding.summary).not.toContain("the selected test did not run");
    expect(storedInv.finding.limitations).toContain(
      "BLOCKED means execution did not complete; the requested test result or change verification is not established.",
    );
  });
  it("keeps cancellation terminal when a late executor result arrives", async () => {
    const a = await setup(),
      report = await seed(a);
    await cancelInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    const repeatedCancellation = await cancelInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(repeatedCancellation.status).toBe("CANCELLED");
    expect(repeatedCancellation.attempts).toMatchObject([
      { requestId: report.requestId, status: "CANCELLED" },
    ]);
    await expect(
      startInvestigationExecution(env, a.userId, a.projectId, a.inv.id),
    ).rejects.toMatchObject({ code: "INVESTIGATION_CANCELLED" });
    await expect(recordInvestigationReport(env.DB, a.projectId, a.inv.id, report)).rejects.toThrow(
      "cancelled",
    );
    expect((await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id)).status).toBe(
      "CANCELLED",
    );
  });
  it("rejects a result that arrives after the server closed a stalled attempt", async () => {
    const a = await setup(),
      report = await seed(a);
    await env.DB.prepare("UPDATE investigations SET status='EXECUTING',updated_at=? WHERE id=?")
      .bind(new Date(Date.now() - 20 * 60000).toISOString(), a.inv.id)
      .run();
    await maintainInvestigations(env.DB);
    const closed = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(closed.status).toBe("BLOCKED");
    await expect(recordInvestigationReport(env.DB, a.projectId, a.inv.id, report)).rejects.toThrow(
      /closed before its result arrived|conflicted/,
    );
    const after = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(after.status).toBe("BLOCKED");
    expect(after.finding).toEqual(closed.finding);
    expect(after.evidence.filter((e) => e.kind === "diagnostic")).toHaveLength(0);
  });
  it("keeps a superseded attempt's late result from replacing the newer attempt", async () => {
    const a = await setup(),
      stale = await seed(a),
      requestId = "req_" + "e".repeat(32),
      at = new Date(Date.now() + 1000).toISOString();
    // The investigation was retried: a newer attempt with its own request is now running.
    await env.DB.prepare(
      "INSERT INTO repository_check_requests(id,project_id,snapshot_json,runner_id,created_at) VALUES(?,?,'{}','local-retry',?)",
    )
      .bind(requestId, a.projectId, at)
      .run();
    await env.DB.prepare(
      "INSERT INTO investigation_attempts(id,investigation_id,request_id,plan_json,status,created_at,updated_at) VALUES(?,?,?,?,'QUEUED',?,?)",
    )
      .bind(
        "iat_" + "f".repeat(32),
        a.inv.id,
        requestId,
        JSON.stringify({ commit: "a".repeat(40), testPath: "test/actual.test.ts" }),
        at,
        at,
      )
      .run();
    await env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?")
      .bind(a.inv.id)
      .run();
    await recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
      ...stale,
      requestId,
      runId: "local-retry",
      status: "SUCCEEDED",
      counts: { passed: 3, failed: 0, skipped: 0 },
      failures: [],
      message: "Newer attempt passed",
      exitCode: 0,
    });
    await expect(recordInvestigationReport(env.DB, a.projectId, a.inv.id, stale)).rejects.toThrow(
      /newer attempt|conflicted/,
    );
    const inv = await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id);
    expect(inv.status).toBe("EVIDENCE_READY");
    expect(inv.finding.summary).toContain("Newer attempt passed");
    const stored = await env.DB.prepare(
      "SELECT request_id,report_json FROM investigation_attempts WHERE investigation_id=? ORDER BY rowid",
    )
      .bind(a.inv.id)
      .all<{ request_id: string; report_json: string | null }>();
    expect(stored.results.map((r) => [r.request_id, r.report_json !== null])).toEqual([
      [stale.requestId, false],
      [requestId, true],
    ]);
  });
});

describe("interaction recordings", () => {
  it("binds captures to the authorized runner and keeps manifests immutable and scoped", async () => {
    const a = await setup(),
      report = await seed(a);
    const item = {
      method: "GET",
      url: "https://api.example/value",
      requestBody: null,
      response: { status: 200, body: { value: 42 } },
      signature: await interactionSignature("GET", "https://api.example/value", null),
    };
    const manifest: RecordingManifest = {
      schemaVersion: 1,
      kind: "json-fetch",
      sourceCommit: report.commit,
      testPath: report.command.testPath!,
      interactions: [item],
      environment: [],
      omissions: [],
      eligible: true,
    };
    await expect(
      saveRecording(env.DB, a.projectId, a.inv.id, report.requestId, report.runId, manifest),
    ).rejects.toThrow("authorize interaction capture");
    await env.DB.prepare("UPDATE investigation_attempts SET plan_json=? WHERE request_id=?")
      .bind(
        JSON.stringify({
          commit: report.commit,
          testPath: manifest.testPath,
          captureInteractions: true,
        }),
        report.requestId,
      )
      .run();
    await expect(
      saveRecording(env.DB, a.projectId, a.inv.id, report.requestId, "another-runner", manifest),
    ).rejects.toThrow("Authorized capture");
    const saved = await saveRecording(
      env.DB,
      a.projectId,
      a.inv.id,
      report.requestId,
      report.runId,
      manifest,
    );
    expect((await getRecording(env.DB, a.userId, a.projectId, saved.id)).manifest).toEqual(
      manifest,
    );
    await expect(getRecording(env.DB, "another-user", a.projectId, saved.id)).rejects.toThrow(
      "not found",
    );
    await expect(
      saveRecording(env.DB, a.projectId, a.inv.id, report.requestId, report.runId, {
        ...manifest,
        environment: [{ name: "EXAMPLE_API_KEY", kind: "credential" }],
      }),
    ).rejects.toThrow("cannot be replaced");
    await expect(
      saveRecording(env.DB, a.projectId, a.inv.id, report.requestId, report.runId, {
        ...manifest,
        sourceCommit: "d".repeat(40),
      }),
    ).rejects.toThrow("revision");
  });
  it("rejects a successful replay result without isolated recording proof", async () => {
    const a = await setup(),
      report = await seed(a);
    await env.DB.prepare("UPDATE investigation_attempts SET plan_json=? WHERE request_id=?")
      .bind(
        JSON.stringify({ commit: report.commit, replayRecording: { id: "rcd_required" } }),
        report.requestId,
      )
      .run();
    await expect(
      recordInvestigationReport(env.DB, a.projectId, a.inv.id, {
        ...report,
        status: "SUCCEEDED",
        counts: { passed: 1, failed: 0, skipped: 0 },
        failures: [],
        exitCode: 0,
      }),
    ).rejects.toThrow("isolated replay evidence");
  });
});

describe("investigation maintenance", () => {
  it("closes interrupted work without repeating it and expires retained artifacts", async () => {
    const a = await setup();
    await seed(a);
    await env.DB.prepare("UPDATE investigations SET status='EXECUTING',updated_at=? WHERE id=?")
      .bind(new Date(Date.now() - 16 * 60000).toISOString(), a.inv.id)
      .run();
    expect((await maintainInvestigations(env.DB)).stale).toBe(1);
    expect(
      (await getInvestigation(env.DB, a.userId, a.projectId, a.inv.id)).finding.summary,
    ).toContain("did not deliver");
    await env.DB.prepare("UPDATE investigations SET updated_at=? WHERE id=?")
      .bind(new Date(Date.now() - 31 * 86400000).toISOString(), a.inv.id)
      .run();
    await maintainInvestigations(env.DB);
    await expect(getInvestigation(env.DB, a.userId, a.projectId, a.inv.id)).rejects.toThrow(
      "not found",
    );
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM investigation_attempts").first<{
          n: number;
        }>()
      )?.n,
    ).toBe(0);
  });
  it("preserves logical cancellation when no external check is attached", async () => {
    const a = await setup();
    await seed(a);
    const stopped = await cancelInvestigationExecution(env, a.userId, a.projectId, a.inv.id);
    expect(stopped.status).toBe("CANCELLED");
    expect(stopped.finding.summary).toContain("cancelled");
  });
});
