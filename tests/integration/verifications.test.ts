import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:workers";
import { getOrCreateGitHubIdentity, createUserSession } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { createInvestigation, getInvestigation } from "../../worker/services/investigation-service";
import { createVerification, getVerification } from "../../worker/services/verification-service";
import {
  investigationPolicyFingerprint,
  investigationRunnerSettingsFingerprint,
  recordInvestigationReport,
  startInvestigationExecution,
} from "../../worker/services/investigation-execution";
import { investigationRequestSchema } from "../../shared/contracts/investigations";
import type { InvestigationReport } from "../../shared/contracts/investigation-execution";
import { ORIGIN } from "./helpers";
let configured: Env;
beforeAll(async () => {
  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  configured = {
    ...env,
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "traceyard",
    GITHUB_APP_WEBHOOK_SECRET: "fixture",
    GITHUB_APP_PRIVATE_KEY:
      "-----BEGIN PRIVATE KEY-----\n" +
      btoa(
        String.fromCharCode(
          ...new Uint8Array(await crypto.subtle.exportKey("pkcs8", key.privateKey)),
        ),
      ) +
      "\n-----END PRIVATE KEY-----",
  };
});
async function fixture(baselineOverrides: Partial<InvestigationReport> = {}) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id: 960,
    login: "verify-owner",
    name: "Owner",
    avatarUrl: null,
  });
  await createUserSession(env.DB, user.id, new Request(ORIGIN));
  const projectId = (await getDefaultProjectId(env.DB, user.id))!,
    at = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO github_installations(id,account_id,account_login,updated_at) VALUES(9,'960','verify-owner',?)",
  )
    .bind(at)
    .run();
  await env.DB.prepare(
    "INSERT INTO project_repositories(project_id,repository_id,installation_id,full_name,default_branch,status,commit_sha,scan_json,updated_at) VALUES(?,9,9,'verify-owner/app','main','DISCOVERED',?,'{}',?)",
  )
    .bind(projectId, "a".repeat(40), at)
    .run();
  const baseline = await createInvestigation(
    env.DB,
    user.id,
    projectId,
    investigationRequestSchema.parse({ question: "Investigate sum" }),
  );
  const runnerSettingsFingerprint = await investigationRunnerSettingsFingerprint({
    directory: ".",
    startScript: "",
    port: 3000,
  });
  const report: InvestigationReport = {
    requestId: "req_" + "a".repeat(32),
    runId: "local-baseline",
    commit: "a".repeat(40),
    status: "FAILED",
    command: { directory: ".", script: "test", testPath: "sum.test.ts" },
    counts: { passed: 0, failed: 1, skipped: 0 },
    failures: [{ file: "sum.test.ts", name: "adds", message: "Expected 3, received -1" }],
    message: "One failed test",
    runnerConfig: runnerSettingsFingerprint,
    durationMs: 200,
    exitCode: 1,
    truncated: false,
    nodeVersion: "v22",
    ...baselineOverrides,
  };
  await env.DB.prepare(
    "INSERT INTO investigation_attempts(id,investigation_id,request_id,plan_json,status,report_json,created_at,updated_at) VALUES(?,?,?,?,'FAILED',?,?,?)",
  )
    .bind(
      "iat_" + "a".repeat(32),
      baseline.id,
      report.requestId,
      JSON.stringify({
        policyFingerprint: await investigationPolicyFingerprint(),
        runnerSettingsFingerprint,
      }),
      JSON.stringify(report),
      at,
      at,
    )
    .run();
  return { userId: user.id, projectId, baseline, report };
}
function github(files: string[], status = "ahead"): typeof fetch {
  return async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/access_tokens")) return Response.json({ token: "fixture" });
    if (path.includes("/compare/"))
      return Response.json({
        status,
        files: files.map((filename) => ({ filename, status: "modified" })),
      });
    throw Error("Unexpected GitHub request: " + path);
  };
}
function githubWithRules(files: string[], requiredChecks: string[]): typeof fetch {
  const checks = requiredChecks.map((context) => ({ context, integration_id: null }));
  const ruleset = {
    id: 28038392,
    name: "Main PR and CI Requirements",
    target: "branch",
    source: "verify-owner/app",
    enforcement: "active",
    conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
    rules: [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: checks },
      },
    ],
  };
  return async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/access_tokens")) return Response.json({ token: "fixture" });
    if (path.endsWith("/rules/branches/main"))
      return Response.json([
        {
          type: "required_status_checks",
          parameters: { required_status_checks: checks },
          ruleset_source_type: "Repository",
          ruleset_source: "verify-owner/app",
          ruleset_id: 28038392,
        },
      ]);
    if (path.endsWith("/rulesets/28038392")) return Response.json(ruleset);
    if (path.includes("/compare/"))
      return Response.json({
        status: "ahead",
        files: files.map((filename) => ({ filename, status: "modified" })),
      });
    throw Error("Unexpected GitHub request: " + path);
  };
}
async function complete(
  a: Awaited<ReturnType<typeof fixture>>,
  candidateId: string,
  overrides: Partial<InvestigationReport> = {},
) {
  const inv = await getInvestigation(env.DB, a.userId, a.projectId, candidateId),
    attempt = inv.attempts![0]!;
  const plan = JSON.parse(
    (await env.DB.prepare("SELECT plan_json FROM investigation_attempts WHERE id=?")
      .bind(attempt.id)
      .first<{ plan_json: string }>())!.plan_json,
  ) as { runnerSettingsFingerprint?: string };
  await env.DB.prepare(
    "UPDATE repository_check_requests SET runner_id='local-candidate' WHERE id=?",
  )
    .bind(attempt.requestId)
    .run();
  // No executor is configured here, so the dispatch closed the attempt. A
  // runner only reports for a launched attempt, so reopen it as launched.
  await env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?")
    .bind(attempt.requestId)
    .run();
  await recordInvestigationReport(env.DB, a.projectId, candidateId, {
    ...a.report,
    requestId: attempt.requestId,
    runId: "local-candidate",
    commit: "b".repeat(40),
    status: "SUCCEEDED",
    counts: { passed: 1, failed: 0, skipped: 0 },
    failures: [],
    message: "One test passed",
    exitCode: 0,
    runnerConfig: a.report.runnerConfig ?? "1".repeat(64),
    runnerSettingsFingerprint: plan.runnerSettingsFingerprint,
    ...overrides,
  });
}
describe("repair verification", () => {
  it("refuses to reuse a baseline after the project is connected to another repository", async () => {
    const a = await fixture();
    await env.DB.prepare(
      "UPDATE project_repositories SET full_name='verify-owner/other' WHERE project_id=?",
    )
      .bind(a.projectId)
      .run();
    await expect(
      createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts"]),
      ),
    ).rejects.toMatchObject({ code: "BASELINE_REPOSITORY_MISMATCH" });
  });

  it("does not present an older report as the result of a blocked retry", async () => {
    const a = await fixture();
    expect(
      (await getInvestigation(env.DB, a.userId, a.projectId, a.baseline.id)).execution?.status,
    ).toBe("FAILED");
    const retry = await startInvestigationExecution(
      configured,
      a.userId,
      a.projectId,
      a.baseline.id,
      {},
      github(["sum.ts"]),
    );
    expect(retry.status).toBe("BLOCKED");
    expect(retry.attempts).toHaveLength(2);
    expect(retry.execution).toBeUndefined();
    expect(retry.evidence.length).toBeGreaterThan(0);
  });
  it("uses a successful latest candidate retry instead of the first blocked attempt", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts"]),
      );
    expect(v.verdict).toBe("BLOCKED");
    await startInvestigationExecution(
      configured,
      a.userId,
      a.projectId,
      v.candidateId,
      { testPath: "sum.test.ts" },
      github(["sum.ts"]),
    );
    const latest = await env.DB.prepare(
      "SELECT id,request_id FROM investigation_attempts WHERE investigation_id=? ORDER BY rowid DESC LIMIT 1",
    )
      .bind(v.candidateId)
      .first<{ id: string; request_id: string }>();
    expect(latest?.id).toBeTruthy();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE repository_check_requests SET runner_id='local-candidate' WHERE id=?",
      ).bind(latest!.request_id),
      env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE id=?").bind(
        latest!.id,
      ),
      env.DB.prepare("UPDATE investigations SET status='EXECUTING' WHERE id=?").bind(v.candidateId),
    ]);
    const latestPlan = JSON.parse(
      (await env.DB.prepare("SELECT plan_json FROM investigation_attempts WHERE id=?")
        .bind(latest!.id)
        .first<{ plan_json: string }>())!.plan_json,
    ) as { runnerSettingsFingerprint?: string };
    await recordInvestigationReport(env.DB, a.projectId, v.candidateId, {
      ...a.report,
      requestId: latest!.request_id,
      runId: "local-candidate",
      commit: "b".repeat(40),
      status: "SUCCEEDED",
      counts: { passed: 1, failed: 0, skipped: 0 },
      failures: [],
      message: "Retry passed",
      exitCode: 0,
      runnerConfig: a.report.runnerConfig,
      runnerSettingsFingerprint: latestPlan.runnerSettingsFingerprint,
    });
    expect(await getVerification(configured, a.userId, a.projectId, v.id)).toMatchObject({
      verdict: "PASSED",
      candidateRun: { commit: "b".repeat(40), status: "SUCCEEDED" },
    });
  });
  it("pins a candidate and preserves the original failure, with idempotent requests", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        "verify-request",
        github(["sum.ts"]),
      );
    expect(v.verdict).toBe("BLOCKED");
    expect(v.evidence).toMatchObject({
      source: "HOSTED_UNATTESTED",
      scope: "FOCUSED",
      claim: expect.not.stringMatching(/PASS/),
      revision: { commit: "b".repeat(40) },
    });
    expect(
      (await getInvestigation(env.DB, a.userId, a.projectId, v.candidateId)).snapshot.commit,
    ).toBe("b".repeat(40));
    const again = await createVerification(
      configured,
      a.userId,
      a.projectId,
      a.baseline.id,
      "b".repeat(40),
      "verify-request",
      github(["sum.ts"]),
    );
    expect(again.id).toBe(v.id);
    await complete(a, v.candidateId);
    expect(await getVerification(configured, a.userId, a.projectId, v.id)).toMatchObject({
      verdict: "PASSED",
      label: "Confirmed",
      baselineRun: { commit: a.report.commit, status: "FAILED" },
      candidateRun: { commit: "b".repeat(40), status: "SUCCEEDED" },
      evidence: {
        schemaVersion: 1,
        source: "HOSTED_UNATTESTED",
        scope: "FOCUSED",
        state: "COMPLETED",
        claim: "FOCUSED_PASS",
        revision: { commit: "b".repeat(40) },
      },
    });
    const reopened = await getInvestigation(env.DB, a.userId, a.projectId, a.baseline.id);
    expect(reopened.verifications).toEqual([
      expect.objectContaining({ id: v.id, baselineId: a.baseline.id, candidateId: v.candidateId }),
    ]);
    expect(reopened.execution?.status).toBe("FAILED");
    const repaired = await getInvestigation(env.DB, a.userId, a.projectId, v.candidateId);
    expect(repaired.execution?.status).toBe("SUCCEEDED");
    expect(repaired.verifications?.[0]?.baselineId).toBe(a.baseline.id);
    expect(
      (await getInvestigation(env.DB, a.userId, a.projectId, a.baseline.id)).snapshot.commit,
    ).toBe("a".repeat(40));
    const row = await env.DB.prepare(
      "SELECT report_json FROM investigation_attempts WHERE investigation_id=?",
    )
      .bind(a.baseline.id)
      .first<{ report_json: string }>();
    expect(JSON.parse(row!.report_json).status).toBe("FAILED");
    await env.DB.prepare(
      "INSERT INTO investigation_attempts(id,investigation_id,request_id,plan_json,status,report_json,created_at,updated_at) VALUES(?,?,?,'{}','SUCCEEDED',?,?,?)",
    )
      .bind(
        "iat_later",
        a.baseline.id,
        "req_later",
        JSON.stringify({ ...a.report, status: "SUCCEEDED" }),
        "2026-11-19T22:00:00Z",
        "2026-11-19T22:00:00Z",
      )
      .run();
    expect(await getVerification(configured, a.userId, a.projectId, v.id)).toMatchObject({
      label: "Confirmed",
      baselineRun: { status: "FAILED" },
    });
  });
  it("does not label changed tests as an established behavior repair", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.test.ts"]),
      );
    await complete(a, v.candidateId);
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("REVIEW_TEST_CHANGES");
    expect(result.evidence).toMatchObject({ state: "COMPLETED", claim: "INCONCLUSIVE" });
    expect(result.evidence.checks).toContainEqual({
      id: "test-inputs-unchanged",
      status: "FAILED",
      required: false,
    });
    expect(result.metrics.agentTokens).toBeNull();
  });
  it("rejects a changed runner configuration before recording the result", async () => {
    const a = await fixture({ runnerConfig: "1".repeat(64) }),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["package.json", "lenient.js", "boot.js"]),
      );
    await expect(
      complete(a, v.candidateId, { runnerSettingsFingerprint: "2".repeat(64) }),
    ).rejects.toMatchObject({ code: "INVESTIGATION_ENVIRONMENT_MISMATCH" });
  });
  it("requires matching server-snapshotted runner settings across attempts", async () => {
    const a = await fixture();
    await env.DB.prepare("UPDATE investigation_attempts SET plan_json=? WHERE investigation_id=?")
      .bind(
        JSON.stringify({
          policyFingerprint: await investigationPolicyFingerprint(),
          runnerSettingsFingerprint: "f".repeat(64),
        }),
        a.baseline.id,
      )
      .run();
    const v = await createVerification(
      configured,
      a.userId,
      a.projectId,
      a.baseline.id,
      "b".repeat(40),
      undefined,
      github(["sum.ts"]),
    );
    await complete(a, v.candidateId);
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.evidence.claim).toBe("INCONCLUSIVE");
    expect(result.evidence.checks).toContainEqual({
      id: "same-runner-settings",
      status: "FAILED",
      required: false,
    });
  });
  it("requires review when only a dependency lockfile changed", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts", "package-lock.json"]),
      );
    await complete(a, v.candidateId);
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("REVIEW_TEST_CHANGES");
    expect(result.changedTests).toEqual(["package-lock.json"]);
    expect(result.evidence.claim).toBe("INCONCLUSIVE");
  });
  it("uses the shared rules for setup files and runner config", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts", "vitest.setup.ts", "vitest.config.ts"]),
      );
    await complete(a, v.candidateId);
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("REVIEW_TEST_CHANGES");
    expect(result.changedTests).toEqual(["vitest.setup.ts", "vitest.config.ts"]);
  });
  it("keeps a verification inconclusive when only one run recorded its runner configuration", async () => {
    const a = await fixture({ runnerConfig: undefined }),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts"]),
      );
    await complete(a, v.candidateId);
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.limitations.join(" ")).toContain("runner configuration");
    expect(result.evidence.claim).toBe("INCONCLUSIVE");
  });
  it("keeps a passing candidate inconclusive when the runtime Node version changed", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts"]),
      );
    await complete(a, v.candidateId, { nodeVersion: "v23.0.0" });
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.evidence.claim).toBe("INCONCLUSIVE");
    expect(result.evidence.checks).toContainEqual({
      id: "known-unchanged-runner-environment",
      status: "FAILED",
      required: false,
    });
  });
  it("does not reuse a baseline report with an unknown execution policy", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts"]),
      );
    await env.DB.prepare(
      "UPDATE investigation_attempts SET plan_json='{}' WHERE investigation_id=?",
    )
      .bind(a.baseline.id)
      .run();
    await complete(a, v.candidateId);
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.evidence.claim).toBe("INCONCLUSIVE");
    expect(result.evidence.checks).toContainEqual({
      id: "same-execution-policy",
      status: "FAILED",
      required: false,
    });
  });
  it("rejects an unrecorded runner configuration beside a changed package.json", async () => {
    const b = await fixture(),
      w = await createVerification(
        configured,
        b.userId,
        b.projectId,
        b.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts", "package.json"]),
      );
    await expect(
      complete(b, w.candidateId, { runnerSettingsFingerprint: "2".repeat(64) }),
    ).rejects.toMatchObject({ code: "INVESTIGATION_ENVIRONMENT_MISMATCH" });
  });
  it("keeps a passing result inconclusive when changed-file integrity is incomplete", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(Array.from({ length: 300 }, (_, n) => `source-${n}.ts`)),
      );
    await complete(a, v.candidateId);
    const result = await getVerification(configured, a.userId, a.projectId, v.id);
    expect(result.verdict).toBe("INCONCLUSIVE");
    expect(result.summary).toContain("incomplete");
    expect(result.evidence.claim).toBe("INCONCLUSIVE");
    expect(result.evidence.checks).toContainEqual({
      id: "comparison-complete",
      status: "FAILED",
      required: false,
    });
  });
  it("rejects unsupported ancestry and reused requests with a different candidate", async () => {
    const a = await fixture();
    await expect(
      createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        undefined,
        github(["sum.ts"], "diverged"),
      ),
    ).rejects.toThrow("derived");
    await createVerification(
      configured,
      a.userId,
      a.projectId,
      a.baseline.id,
      "b".repeat(40),
      "verify-request",
      github(["sum.ts"]),
    );
    await expect(
      createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "c".repeat(40),
        "verify-request",
        github(["sum.ts"]),
      ),
    ).rejects.toThrow("different verification");
  });
  it("binds REQUIRED evidence to the requested ruleset and never treats selected-test coverage as green", async () => {
    const a = await fixture(),
      request = {
        scope: "REQUIRED" as const,
        requiredCheckPolicy: {
          source: "GITHUB_RULESET" as const,
          rulesetId: 28038392,
          targetRef: "refs/heads/main",
        },
      },
      fetcher = githubWithRules(["sum.ts"], ["integration", "unit"]),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        "required-request",
        fetcher,
        request,
      );
    expect(v).toMatchObject({ scope: "REQUIRED", verdict: "INCONCLUSIVE", label: "Inconclusive" });
    expect(v.evidence).toMatchObject({
      scope: "REQUIRED",
      claim: "INCONCLUSIVE",
      requiredCheckPolicy: {
        source: "GITHUB_RULESET",
        rulesetId: 28038392,
        targetRef: "refs/heads/main",
        candidateCommit: "b".repeat(40),
        expectedCheckIds: ["integration", "unit"],
      },
    });
    expect(v.evidence.requiredCheckPolicy?.configurationFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(v.limitations.join(" ")).toContain("Required contexts not collected: integration, unit");
    expect(v.evidence.checks.some((check) => check.required)).toBe(false);
    await expect(
      createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        "required-request",
        fetcher,
        {
          ...request,
          requiredCheckPolicy: { ...request.requiredCheckPolicy, rulesetId: 28038393 },
        },
      ),
    ).rejects.toMatchObject({ code: "VERIFICATION_REQUEST_REUSED" });
  });
  it("marks REQUIRED evidence stale when the resolved ruleset configuration changes", async () => {
    const a = await fixture(),
      request = {
        scope: "REQUIRED" as const,
        requiredCheckPolicy: {
          source: "GITHUB_RULESET" as const,
          rulesetId: 28038392,
          targetRef: "refs/heads/main",
        },
      },
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        "ruleset-change",
        githubWithRules(["sum.ts"], ["integration", "unit"]),
        request,
      );
    const changed = await getVerification(
      configured,
      a.userId,
      a.projectId,
      v.id,
      githubWithRules(["sum.ts"], ["integration", "unit", "release"]),
    );
    expect(changed).toMatchObject({ scope: "REQUIRED", verdict: "INCONCLUSIVE" });
    expect(changed.evidence).toMatchObject({ state: "STALE", claim: "INCONCLUSIVE" });
    expect(changed.evidence.limitations.join(" ")).toContain(
      "ruleset changed or could not be resolved",
    );
    expect(changed.evidence.requiredCheckPolicy?.expectedCheckIds).toEqual(["integration", "unit"]);
  });
  it("keeps FULL verification unsupported and non-passing", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        "full-request",
        github(["sum.ts"]),
        { scope: "FULL" },
      );
    expect(v).toMatchObject({ scope: "FULL", verdict: "INCONCLUSIVE", label: "Inconclusive" });
    expect(v.evidence).toMatchObject({ scope: "FULL", claim: "INCONCLUSIVE" });
    expect(v.evidence.limitations.join(" ")).toContain(
      "separate repository-owned full-suite policy",
    );
  });
  it("does not infer a required-check set when the referenced ruleset is unresolved", async () => {
    const a = await fixture(),
      v = await createVerification(
        configured,
        a.userId,
        a.projectId,
        a.baseline.id,
        "b".repeat(40),
        "unknown-ruleset",
        githubWithRules(["sum.ts"], ["integration", "unit"]),
        {
          scope: "REQUIRED",
          requiredCheckPolicy: {
            source: "GITHUB_RULESET",
            rulesetId: 12345678,
            targetRef: "refs/heads/main",
          },
        },
      );
    expect(v).toMatchObject({ scope: "REQUIRED", verdict: "INCONCLUSIVE" });
    expect(v.evidence).toMatchObject({ state: "STALE", scope: "REQUIRED", claim: "INCONCLUSIVE" });
    expect(v.evidence.requiredCheckPolicy).toBeUndefined();
    expect(v.evidence.limitations.join(" ")).toContain("ruleset could not be resolved");
  });
});
