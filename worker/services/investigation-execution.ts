import { cancelRepositoryCheck } from "../repositories/cancel-check";
import type {
  InvestigationPlan,
  InvestigationReport,
} from "../../shared/contracts/investigation-execution";
import { flakinessOutcome } from "../../shared/contracts/investigation-execution";
import { redact } from "../../shared/contracts/traces";
import { ApiError, badRequest, conflict, notFound } from "../api/errors";
import { dispatchRepositoryChecks } from "../repositories/checks";
import { githubRequest } from "../repositories/github";
import {
  getInvestigation,
  createInvestigation,
  requireInvestigationProject,
} from "./investigation-service";
import { getRecording } from "./recording-service";
import type { InvestigationRequest } from "../../shared/contracts/investigations";
import {
  canonicalJson,
  deriveEvidenceOutcome,
  evidenceEnvelopeSchema,
} from "../../shared/contracts/evidence";
import { runnerConfigSchema } from "../../shared/repository/workspace";
import { sha256Hex } from "../lib/crypto";

const EXECUTION_POLICY = {
  id: "traceyard-focused-investigation",
  version: 1,
  runnerProtocol: 3,
  accept: ["authorized-runner", "exact-revision", "exact-selected-test", "known-runner-config"],
} as const;

export async function investigationPolicyFingerprint() {
  return sha256Hex(canonicalJson(EXECUTION_POLICY));
}

export async function investigationRunnerSettingsFingerprint(config: unknown) {
  return sha256Hex(canonicalJson(config));
}

export async function investigationInputFingerprint(plan: InvestigationPlan) {
  const { policyFingerprint: _policy, inputFingerprint: _input, ...inputs } = plan;
  return sha256Hex(canonicalJson(inputs));
}

export async function beginInvestigation(
  env: Env,
  userId: string,
  projectId: string,
  request: InvestigationRequest,
  fetcher: typeof fetch = fetch,
) {
  await requireInvestigationProject(env.DB, userId, projectId);
  if (request.expectedRepository) {
    const connected = await env.DB.prepare(
      "SELECT full_name FROM project_repositories WHERE project_id=?",
    )
      .bind(projectId)
      .first<{ full_name: string }>();
    if (connected?.full_name.toLowerCase() !== request.expectedRepository.toLowerCase())
      throw conflict(
        "REPOSITORY_MISMATCH",
        "This connection belongs to " +
          (connected?.full_name ?? "a project without a repository") +
          ". Select the intended project before investigating its code.",
      );
  }
  if (request.commit) {
    if (request.mode !== "execute" || request.target.kind !== "source") {
      throw badRequest(
        "COMMIT_SELECTION_UNSUPPORTED",
        "Explicit commit selection is supported for source-targeted execute investigations.",
      );
    }
    const repo = await env.DB.prepare(
      "SELECT full_name,installation_id FROM project_repositories WHERE project_id=?",
    )
      .bind(projectId)
      .first<{ full_name: string; installation_id: number | null }>();
    if (!repo?.installation_id || !repo.full_name) {
      throw badRequest(
        "REPOSITORY_ACCESS_REQUIRED",
        "Connect GitHub repository access to execute an explicit commit revision.",
      );
    }
    let validatedCommit: string;
    try {
      const commitData = await githubRequest<{ sha: string }>(
        env,
        repo.installation_id,
        `/repos/${repo.full_name}/commits/${encodeURIComponent(request.commit)}`,
        {},
        fetcher,
      );
      if (!commitData?.sha || commitData.sha.toLowerCase() !== request.commit.toLowerCase()) {
        throw notFound("The selected commit was not found in the connected repository.");
      }
      validatedCommit = commitData.sha;
    } catch (error) {
      if (error instanceof ApiError) {
        const ghStatus = (error.details as { githubStatus?: number } | undefined)?.githubStatus;
        if (ghStatus === 404 || error.status === 404) {
          throw notFound("The selected commit was not found in the connected repository.");
        }
        if (ghStatus !== undefined) {
          throw badRequest(
            "COMMIT_INACCESSIBLE",
            "The selected commit is inaccessible through the connected repository installation.",
            { githubStatus: ghStatus },
          );
        }
      }
      throw error;
    }
    const inv = await createInvestigation(env.DB, userId, projectId, request, {
      repository: repo.full_name,
      commit: validatedCommit,
      filesScanned: 0,
      warnings: ["The selected revision will be indexed by its executor."],
    });
    return startInvestigationExecution(
      env,
      userId,
      projectId,
      inv.id,
      {
        initial: true,
        testPath: request.testPath,
        testCase: request.testCase,
        captureInteractions: request.captureInteractions,
      },
      fetcher,
    );
  }
  const recording =
    request.mode === "replay" && request.recordingId
      ? await getRecording(env.DB, userId, projectId, request.recordingId)
      : null;
  if (request.mode === "replay" && (!recording?.eligible || !recording.manifest.sourceCommit))
    throw conflict(
      "REPLAY_UNAVAILABLE",
      "Select a complete eligible recording with a known source revision.",
    );
  const repo = recording
    ? await env.DB.prepare("SELECT full_name FROM project_repositories WHERE project_id=?")
        .bind(projectId)
        .first<{ full_name: string }>()
    : null;
  const inv = await createInvestigation(
    env.DB,
    userId,
    projectId,
    request,
    recording
      ? {
          repository: repo?.full_name ?? null,
          commit: recording.manifest.sourceCommit,
          filesScanned: 0,
          warnings: ["Replay uses retained JSON fetch interactions in an isolated runtime."],
        }
      : undefined,
  );
  return request.mode === "analyze"
    ? inv
    : startInvestigationExecution(
        env,
        userId,
        projectId,
        inv.id,
        {
          initial: true,
          testPath: request.testPath ?? recording?.manifest.testPath,
          testCase: request.testCase,
          captureInteractions: request.captureInteractions,
          replayRecording: recording
            ? { id: recording.id, manifest: recording.manifest }
            : undefined,
        },
        fetcher,
      );
}
import { randomId } from "../lib/crypto";
import { nowIso } from "../lib/time";

export async function startInvestigationExecution(
  env: Env,
  userId: string,
  projectId: string,
  id: string,
  options: {
    testPath?: string;
    testCase?: string;
    initial?: boolean;
    changedFiles?: string[];
    captureInteractions?: boolean;
    flakeCandidate?: string;
    replayRecording?: InvestigationPlan["replayRecording"];
  } = {},
  fetcher: typeof fetch = fetch,
) {
  const inv = await getInvestigation(env.DB, userId, projectId, id);
  const attemptCount = inv.attempts.length;
  if (inv.status === "EXECUTING" || (options.initial && attemptCount)) return inv;
  if (inv.status === "CANCELLED")
    throw conflict("INVESTIGATION_CANCELLED", "Start a new investigation after cancellation.");
  if (attemptCount >= 3)
    throw conflict(
      "INVESTIGATION_ATTEMPT_LIMIT",
      "This investigation reached its three-attempt budget. Its evidence remains available.",
    );
  const configRow = await env.DB.prepare(
    "SELECT config_json FROM repository_runner_configs WHERE project_id=?",
  )
    .bind(projectId)
    .first<{ config_json: string }>();
  const runnerConfig = runnerConfigSchema.parse(configRow ? JSON.parse(configRow.config_json) : {});
  const claim = await env.DB.prepare(
    "UPDATE investigations SET status='EXECUTING',updated_at=? WHERE id=? AND project_id=? AND status IN ('EVIDENCE_READY','BLOCKED') RETURNING id",
  )
    .bind(nowIso(), id, projectId)
    .first();
  if (!claim) return getInvestigation(env.DB, userId, projectId, id);
  const requestId = randomId("req"),
    attemptId = randomId("iat"),
    at = nowIso();
  const plan: InvestigationPlan = {
    investigationId: id,
    requestId,
    question: inv.question,
    ...(options.testPath ? { testPath: options.testPath } : {}),
    ...(options.testCase ? { testCase: options.testCase } : {}),
    ...(options.changedFiles ? { changedFiles: options.changedFiles, maxTestFiles: 3 } : {}),
    ...(options.captureInteractions ? { captureInteractions: true } : {}),
    ...(options.flakeCandidate ? { flakeCandidate: options.flakeCandidate } : {}),
    ...(options.replayRecording ? { replayRecording: options.replayRecording } : {}),
    commit: inv.snapshot.commit,
    timeoutMs: 120000,
  };
  plan.runnerSettingsFingerprint = await investigationRunnerSettingsFingerprint(runnerConfig);
  plan.policyFingerprint = await investigationPolicyFingerprint();
  plan.inputFingerprint = await investigationInputFingerprint(plan);
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO investigation_attempts(id,investigation_id,request_id,plan_json,status,created_at,updated_at) VALUES(?,?,?,?,'QUEUED',?,?)",
      ).bind(attemptId, id, requestId, JSON.stringify(plan), at, at),
      env.DB.prepare(
        "INSERT INTO repository_check_requests(id,project_id,snapshot_json,created_at) VALUES(?,?,?,?)",
      ).bind(
        requestId,
        projectId,
        JSON.stringify({
          config: runnerConfig,
          cases: [],
          investigation: plan,
        }),
        at,
      ),
    ]);
    const check = await dispatchRepositoryChecks(
      env,
      projectId,
      fetcher,
      requestId,
      "investigation:" + requestId,
    );
    await env.DB.prepare("UPDATE investigation_attempts SET check_id=?,updated_at=? WHERE id=?")
      .bind(check.id, nowIso(), attemptId)
      .run();
    if (check.state === "UNKNOWN")
      await env.DB.prepare(
        "UPDATE investigations SET status='BLOCKED',finding_json=?,updated_at=? WHERE id=?",
      )
        .bind(
          JSON.stringify({
            summary:
              "The executor did not confirm launch. Traceyard will not launch duplicate work automatically.",
            basis: "observed",
            limitations: ["Execution outcome is unconfirmed."],
            nextAction: "Inspect the associated repository check.",
          }),
          nowIso(),
          id,
        )
        .run();
  } catch (error) {
    const summary =
      error instanceof ApiError
        ? error.message
        : "The investigation executor is unavailable. Source evidence remains available.";
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE investigation_attempts SET status='BLOCKED',updated_at=? WHERE id=?",
      ).bind(nowIso(), attemptId),
      env.DB.prepare(
        "UPDATE investigations SET status='BLOCKED',finding_json=?,updated_at=? WHERE id=?",
      ).bind(
        JSON.stringify({
          summary,
          code: error instanceof ApiError ? error.code : undefined,
          basis: "observed",
          limitations: ["The selected test has not executed."],
          nextAction:
            error instanceof ApiError && error.code === "CI_SETUP_REQUIRED"
              ? "Review the workflow change, create the setup PR, then merge it on GitHub and rerun this test."
              : "Inspect execution availability and retry when ready.",
        }),
        nowIso(),
        id,
      ),
    ]);
  }
  return getInvestigation(env.DB, userId, projectId, id);
}
export async function recordInvestigationReport(
  db: D1Database,
  projectId: string,
  id: string,
  report: InvestigationReport,
) {
  const row = await db
    .prepare(
      "SELECT a.id,a.plan_json,a.report_json,a.status,r.runner_id,r.snapshot_json,i.status AS investigation_status,EXISTS(SELECT 1 FROM investigation_attempts n WHERE n.investigation_id=a.investigation_id AND n.rowid>a.rowid) AS superseded FROM investigation_attempts a JOIN investigations i ON i.id=a.investigation_id JOIN repository_check_requests r ON r.id=a.request_id AND r.project_id=i.project_id WHERE a.investigation_id=? AND a.request_id=? AND i.project_id=?",
    )
    .bind(id, report.requestId, projectId)
    .first<{
      id: string;
      plan_json: string;
      report_json: string | null;
      status: string;
      runner_id: string | null;
      snapshot_json: string;
      investigation_status: string;
      superseded: number;
    }>();
  if (!row) throw notFound("Investigation attempt not found.");
  const plan = JSON.parse(row.plan_json) as InvestigationPlan;
  const requestSnapshot = JSON.parse(row.snapshot_json) as {
    config?: unknown;
    investigation?: InvestigationPlan;
  };
  const snapshotPlan = requestSnapshot.investigation;
  if (
    plan.policyFingerprint ||
    plan.inputFingerprint ||
    plan.runnerSettingsFingerprint ||
    snapshotPlan?.policyFingerprint ||
    snapshotPlan?.inputFingerprint ||
    snapshotPlan?.runnerSettingsFingerprint
  ) {
    if (
      !plan.policyFingerprint ||
      !plan.inputFingerprint ||
      !plan.runnerSettingsFingerprint ||
      !snapshotPlan ||
      canonicalJson(snapshotPlan) !== canonicalJson(plan) ||
      plan.policyFingerprint !== (await investigationPolicyFingerprint()) ||
      plan.inputFingerprint !== (await investigationInputFingerprint(plan)) ||
      plan.runnerSettingsFingerprint !==
        (await investigationRunnerSettingsFingerprint(requestSnapshot.config))
    )
      throw conflict(
        "INVESTIGATION_IDENTITY_MISMATCH",
        "The stored execution policy or requested inputs changed; this report was not recorded.",
      );
  }
  if (
    report.flakeRuns &&
    (!plan.flakeCandidate ||
      !report.flakeRuns.every(
        (run, index) =>
          run.commit === (index < 3 ? plan.commit : plan.flakeCandidate) &&
          run.attempt === (index % 3) + 1,
      ))
  )
    throw conflict(
      "FLAKE_RUN_MISMATCH",
      "The reported flakiness attempts differ from the selected revisions.",
    );
  if (plan.flakeCandidate && !report.flakeRuns && report.status !== "BLOCKED")
    throw conflict("FLAKE_RUNS_REQUIRED", "A flakiness result needs all six recorded attempts.");
  if (
    plan.replayRecording &&
    report.status === "SUCCEEDED" &&
    (!report.replay ||
      report.replay.recordingId !== plan.replayRecording.id ||
      report.replay.diverged)
  )
    throw conflict(
      "REPLAY_PROOF_REQUIRED",
      "A replay cannot claim success without matching isolated replay evidence.",
    );
  if (row.runner_id !== report.runId)
    throw conflict(
      "INVESTIGATION_RUNNER_MISMATCH",
      "This report does not belong to the authorized runner.",
    );
  if (plan.commit && plan.commit !== report.commit && report.status !== "BLOCKED")
    throw conflict(
      "INVESTIGATION_REVISION_MISMATCH",
      "The executed revision differs from the investigation snapshot.",
    );
  if (
    report.status !== "BLOCKED" &&
    ((plan.testPath && plan.testPath !== report.command.testPath) ||
      plan.testCase !== report.command.testCase ||
      (plan.testCase && report.counts.passed + report.counts.failed + report.counts.skipped !== 1))
  )
    throw conflict(
      "INVESTIGATION_TEST_MISMATCH",
      "The executed test differs from the requested test.",
    );
  if (
    (plan.policyFingerprint || plan.inputFingerprint || plan.runnerSettingsFingerprint) &&
    report.status !== "BLOCKED" &&
    (!report.runnerConfig || (plan.runnerSettingsFingerprint && !report.runnerSettingsFingerprint))
  )
    throw conflict(
      "INVESTIGATION_ENVIRONMENT_UNKNOWN",
      "The runner did not report its test configuration, so this result cannot be retained as verified evidence.",
    );
  if (
    report.status !== "BLOCKED" &&
    plan.runnerSettingsFingerprint &&
    report.runnerSettingsFingerprint !== plan.runnerSettingsFingerprint
  )
    throw conflict(
      "INVESTIGATION_ENVIRONMENT_MISMATCH",
      "The runner test configuration differs from the investigation plan.",
    );
  if (row.report_json) {
    const stored = JSON.parse(row.report_json) as Record<string, unknown>;
    const storedWithoutEvidence = { ...stored };
    delete storedWithoutEvidence.evidence;
    const incomingWithoutEvidence = { ...report } as Record<string, unknown>;
    delete incomingWithoutEvidence.evidence;
    if (
      canonicalJson(redact(storedWithoutEvidence)) !==
      canonicalJson(redact(incomingWithoutEvidence))
    )
      throw conflict("INVESTIGATION_REPORT_CHANGED", "A completed attempt cannot be overwritten.");
    return;
  }
  if (row.investigation_status === "CANCELLED")
    throw conflict("INVESTIGATION_CANCELLED", "The investigation was cancelled.");
  // A result only counts for the open, newest attempt. An attempt the server
  // already closed (timed out, blocked or cancelled), or one a newer attempt
  // replaced, must not overwrite the investigation's current state.
  if (row.superseded)
    throw conflict(
      "INVESTIGATION_ATTEMPT_SUPERSEDED",
      "A newer attempt replaced this one, so its result was not recorded.",
    );
  if (row.status !== "QUEUED" && row.status !== "RUNNING")
    throw conflict(
      "INVESTIGATION_ATTEMPT_CLOSED",
      "This attempt was closed before its result arrived, so its result was not recorded.",
    );
  const summary =
    report.message +
    (report.failures[0]
      ? " " + report.failures[0].name + ": " + report.failures[0].message.slice(0, 1000)
      : "");
  const partiallyExecutedBlocked =
    report.status === "BLOCKED" &&
    (report.counts.passed > 0 ||
      report.counts.failed > 0 ||
      report.checks?.some((check) => check.status !== "BLOCKED"));
  const outcomeLabel = report.flakeRuns
    ? report.status === "BLOCKED"
      ? "Blocked focused flakiness check; not all test attempts ran: "
      : "Recorded focused flakiness attempts (not repository-wide verification): "
    : report.status === "SUCCEEDED"
      ? "Executed focused test passed (not repository-wide verification): "
      : report.status === "FAILED"
        ? "Executed focused test failed (not repository-wide verification): "
        : partiallyExecutedBlocked
          ? "Blocked focused test attempt after partial execution; some selected checks ran, but the aggregate attempt did not complete: "
          : "Blocked focused test attempt; the selected test did not run: ";
  const finding = {
    summary: `${outcomeLabel}${String(
      redact(report.flakeRuns ? flakinessOutcome(report.flakeRuns).summary : summary),
    )}`,
    basis: "observed",
    limitations: [
      ...(report.truncated
        ? ["Failure evidence was truncated; not all details are retained."]
        : []),
      ...(report.status === "BLOCKED"
        ? [
            "BLOCKED means execution did not complete; the requested test result or change verification is not established.",
          ]
        : [
            "These results cover the selected test execution, not the entire application.",
            "EVIDENCE_READY means evidence was recorded; it does not mean the question was answered, code was executed beyond the recorded attempt, or the wider change was verified.",
          ]),
    ],
    nextAction: plan.flakeCandidate
      ? "Compare the attempts for each commit. Use the recorded counts and conditions when interpreting the result."
      : report.status === "FAILED"
        ? "Inspect the failure evidence, repair the relevant code, then verify the candidate."
        : report.status === "BLOCKED"
          ? "Resolve the reported prerequisite or select an indexed test."
          : "Inspect verification coverage before drawing broader conclusions.",
  };
  const at = nowIso();
  const evidence = await buildEvidenceEnvelope(projectId, row.id, plan, report, at);
  const json = JSON.stringify(redact({ ...report, evidence }));
  const reportPayload = (value: Record<string, unknown>) => {
    const withoutEvidence = { ...value };
    delete withoutEvidence.evidence;
    return canonicalJson(redact(withoutEvidence));
  };
  await db.batch([
    db
      .prepare(
        "UPDATE investigation_attempts SET status=?,report_json=?,updated_at=? WHERE id=? AND report_json IS NULL AND status IN ('QUEUED','RUNNING') AND NOT EXISTS(SELECT 1 FROM investigation_attempts n WHERE n.investigation_id=investigation_attempts.investigation_id AND n.rowid>investigation_attempts.rowid) AND EXISTS(SELECT 1 FROM investigations WHERE id=? AND status!='CANCELLED')",
      )
      .bind(report.status, json, at, row.id, id),
    db
      .prepare(
        "INSERT INTO investigation_evidence(id,investigation_id,kind,basis,title,content_json,truncated,created_at) SELECT ?,?,'diagnostic','observed',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM investigation_evidence WHERE id=?) AND EXISTS(SELECT 1 FROM investigation_attempts WHERE id=? AND report_json=?)",
      )
      .bind(
        "evd_" + row.id.slice(4),
        id,
        report.flakeRuns ? "Flakiness attempts" : "Focused test execution",
        json,
        Number(report.truncated),
        at,
        "evd_" + row.id.slice(4),
        row.id,
        json,
      ),
    db
      .prepare(
        "UPDATE investigations SET status=?,finding_json=?,updated_at=? WHERE id=? AND status!='CANCELLED' AND EXISTS(SELECT 1 FROM investigation_attempts WHERE id=? AND report_json=?)",
      )
      .bind(
        report.status === "BLOCKED" ? "BLOCKED" : "EVIDENCE_READY",
        JSON.stringify(finding),
        at,
        id,
        row.id,
        json,
      ),
  ]);
  const retained = await db
    .prepare("SELECT report_json FROM investigation_attempts WHERE id=?")
    .bind(row.id)
    .first<{ report_json: string | null }>();
  if (
    !retained?.report_json ||
    reportPayload(JSON.parse(retained.report_json)) !==
      reportPayload(report as unknown as Record<string, unknown>)
  )
    throw conflict(
      "INVESTIGATION_REPORT_CHANGED",
      "The result conflicted with a completed or cancelled attempt.",
    );
}

async function buildEvidenceEnvelope(
  projectId: string,
  attemptId: string,
  plan: InvestigationPlan,
  report: InvestigationReport,
  reportReceivedAt: string,
) {
  const checks = (
    report.checks?.length
      ? report.checks.map((check) => ({
          id: check.testPath,
          status:
            check.status === "SUCCEEDED"
              ? ("PASSED" as const)
              : check.status === "FAILED"
                ? ("FAILED" as const)
                : ("BLOCKED" as const),
          required: false,
        }))
      : [
          {
            id: report.command.testPath ?? "selected-test",
            status:
              report.status === "SUCCEEDED"
                ? ("PASSED" as const)
                : report.status === "FAILED"
                  ? ("FAILED" as const)
                  : ("BLOCKED" as const),
            required: false,
          },
        ]
  ) satisfies Array<{
    id: string;
    status: "PASSED" | "FAILED" | "BLOCKED";
    required: boolean;
  }>;
  const state = report.status === "SUCCEEDED" ? "COMPLETED" : report.status;
  const outcome = deriveEvidenceOutcome({ state, scope: "FOCUSED", checks });
  const inputFingerprint = plan.inputFingerprint ?? (await investigationInputFingerprint(plan));
  const policyFingerprint = plan.policyFingerprint ?? (await investigationPolicyFingerprint());
  const environmentFingerprint =
    plan.runnerSettingsFingerprint ??
    report.runnerSettingsFingerprint ??
    report.runnerConfig ??
    (await sha256Hex(canonicalJson({ nodeVersion: report.nodeVersion })));
  const worktreeFingerprint = report.commit
    ? null
    : await sha256Hex(canonicalJson({ projectId, attemptId, command: report.command }));
  const limitations = [
    "These results cover the selected test execution, not the entire application.",
    "The runner did not provide an authoritative execution-start timestamp; startedAt is null.",
    ...(report.coverage?.omittedTests
      ? [`${report.coverage.omittedTests} related test file(s) were not executed.`]
      : []),
    ...(report.truncated ? ["Failure evidence was truncated; not all details are retained."] : []),
    ...(!plan.runnerSettingsFingerprint && (report.runnerSettingsFingerprint || report.runnerConfig)
      ? [
          "The runner-reported environment fingerprint is unverified because this legacy plan has no server snapshot.",
        ]
      : []),
    ...(report.commit
      ? []
      : ["No exact commit was supplied; this result is not attested to a repository revision."]),
  ];
  return evidenceEnvelopeSchema.parse({
    schemaVersion: 1,
    evidenceId: `ev_${attemptId}`,
    runId: report.runId,
    requestId: report.requestId,
    repositoryId: `project:${projectId}`,
    source: report.commit ? "HOSTED_UNATTESTED" : "LOCAL_PROVISIONAL",
    scope: "FOCUSED",
    state: outcome.state,
    claim: outcome.claim,
    revision: {
      commit: report.commit,
      worktreeFingerprint,
      inputFingerprint,
      policyFingerprint,
      environmentFingerprint,
    },
    checks,
    limitations,
    next:
      report.status === "FAILED"
        ? "Inspect the failure evidence, repair the relevant code, then verify the candidate."
        : report.status === "BLOCKED"
          ? "Resolve the reported prerequisite or select an indexed test."
          : "Inspect verification coverage before drawing broader conclusions.",
    startedAt: null,
    completedAt: report.status === "BLOCKED" ? null : reportReceivedAt,
  });
}

export async function cancelInvestigation(
  db: D1Database,
  userId: string,
  projectId: string,
  id: string,
) {
  await getInvestigation(db, userId, projectId, id);
  await db.batch([
    db
      .prepare(
        "UPDATE investigations SET status='CANCELLED',updated_at=? WHERE id=? AND project_id=?",
      )
      .bind(nowIso(), id, projectId),
    db
      .prepare(
        "UPDATE investigation_attempts SET status='CANCELLED',updated_at=? WHERE investigation_id=? AND status IN ('QUEUED','RUNNING')",
      )
      .bind(nowIso(), id),
  ]);
  return getInvestigation(db, userId, projectId, id);
}

export async function cancelInvestigationExecution(
  env: Env,
  userId: string,
  projectId: string,
  id: string,
  fetcher: typeof fetch = fetch,
) {
  await cancelInvestigation(env.DB, userId, projectId, id);
  const attempt = await env.DB.prepare(
    "SELECT check_id FROM investigation_attempts WHERE investigation_id=? ORDER BY created_at DESC,id DESC LIMIT 1",
  )
    .bind(id)
    .first<{ check_id: string | null }>();
  let limitation = "No external check was attached.";
  if (attempt?.check_id) {
    try {
      await cancelRepositoryCheck(env, userId, projectId, attempt.check_id, fetcher);
      limitation = "External cancellation was requested. The executor may take time to stop.";
    } catch {
      limitation =
        "The external executor did not confirm cancellation. Its execution timeout still applies; no late result will replace this record.";
    }
  }
  await env.DB.prepare(
    "UPDATE investigations SET finding_json=?,updated_at=? WHERE id=? AND project_id=?",
  )
    .bind(
      JSON.stringify({
        summary: "This investigation was cancelled.",
        basis: "observed",
        limitations: [limitation],
        nextAction: "Start a new investigation when ready.",
      }),
      nowIso(),
      id,
      projectId,
    )
    .run();
  return getInvestigation(env.DB, userId, projectId, id);
}
