import type { ChangeRecord } from "../../shared/contracts/assurance";
import { badRequest, conflict, notFound } from "../api/errors";
import { githubRequest } from "../repositories/github";
import {
  checkAndInvalidateStaleAssessment,
  getChangeRecord,
} from "./change-record-service";

export interface GitHubCheckRunPayload {
  name: string;
  head_sha: string;
  status: "completed";
  conclusion: "success" | "failure" | "action_required" | "neutral";
  external_id: string;
  output: {
    title: string;
    summary: string;
    text: string;
  };
}

/**
 * Deterministically map a ChangeRecord to a GitHub Check Run payload.
 * Never maps INSUFFICIENT_EVIDENCE, VIOLATION, superseded, or provisional local assessments to success.
 */
export function buildGitHubCheckRunPayload(record: ChangeRecord): GitHubCheckRunPayload {
  if (record.supersededByAssessmentId) {
    throw conflict(
      "ASSESSMENT_SUPERSEDED",
      `Assessment ${record.assessmentId} was superseded by ${record.supersededByAssessmentId}.`,
    );
  }
  if (record.changeSet.isProvisionalLocal || !record.changeSet.headCommit) {
    throw badRequest(
      "COMMIT_REQUIRED_FOR_GITHUB_CHECK",
      "Provisional local worktree assessments cannot publish a GitHub Check Run.",
    );
  }

  let conclusion: GitHubCheckRunPayload["conclusion"] = "action_required";
  let title = "Traceyard Assurance: Insufficient Evidence";

  if (record.outcome === "SATISFIED") {
    conclusion = "success";
    title = "Traceyard Assurance: Satisfied";
  } else if (record.outcome === "AUTHORIZED_EXCEPTION") {
    conclusion = "success";
    title = "Traceyard Assurance: Authorized Exception";
  } else if (record.outcome === "VIOLATION") {
    conclusion = "failure";
    title = "Traceyard Assurance: Engineering Violation";
  }

  const violated = record.obligations.filter((o) => o.status === "VIOLATED");
  const missing = record.obligations.filter(
    (o) => !["SATISFIED", "VIOLATED", "WAIVED_BY_AUTHORIZED_EXCEPTION"].includes(o.status),
  );

  const summaryLines = [
    `Outcome: **${record.outcome}**`,
    `Assessment: \`${record.assessmentId}\``,
    `Snapshot: \`${record.snapshotId}\``,
    `Policy: \`${record.policy.policyId}@${record.policy.version}\` (\`${record.policyFingerprint.slice(0, 12)}\`)`,
    `Obligations: ${record.obligations.length} total, ${violated.length} violated, ${missing.length} unresolved`,
  ];

  const detailLines = record.obligations.map(
    (o) =>
      `- [${o.status}] \`${o.validationType}\` on \`${o.applicableEntityName}\`: ${o.limitation ?? o.reason}`,
  );

  return {
    name: "Traceyard Change Assurance",
    head_sha: record.changeSet.headCommit,
    status: "completed",
    conclusion,
    external_id: record.assessmentId,
    output: {
      title,
      summary: summaryLines.join("\n"),
      text: detailLines.join("\n").slice(0, 60000),
    },
  };
}

export async function publishAssuranceGitHubCheck(
  env: Env,
  workspaceId: string,
  assessmentId: string,
  projectId: string,
  fetcher: typeof fetch = fetch,
): Promise<{ payload: GitHubCheckRunPayload; published: boolean; checkRunId: number | null }> {
  const loaded = await getChangeRecord(env.DB, workspaceId, assessmentId);
  const { record, becameStale, staleReasons } = await checkAndInvalidateStaleAssessment(
    env.DB,
    workspaceId,
    loaded,
    "github_check_publisher",
    projectId,
  );
  if (becameStale || record.obligations.some((o) => o.status === "STALE")) {
    throw conflict(
      "ASSESSMENT_STALE",
      `Assessment ${assessmentId} is stale and cannot publish a current GitHub Check: ${staleReasons.join(" ") || "Inputs changed."}`,
    );
  }
  const payload = buildGitHubCheckRunPayload(record);

  const repo = await env.DB.prepare(
    `SELECT r.full_name, r.installation_id
     FROM project_repositories r
     JOIN projects p ON p.id=r.project_id
     JOIN github_installations g ON g.id=r.installation_id
     WHERE r.project_id=? AND p.owner_user_id=? AND g.suspended=0`,
  )
    .bind(projectId, workspaceId)
    .first<{ full_name: string; installation_id: number | null }>();

  if (!repo?.installation_id) {
    throw notFound("Connected GitHub repository installation not found.");
  }

  const created = await githubRequest<{ id: number }>(
    env,
    repo.installation_id,
    `/repos/${repo.full_name}/check-runs`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    fetcher,
  );

  return { payload, published: true, checkRunId: created.id ?? null };
}
