import { assessComposition } from "../../packages/core/src/composition-engine.mjs";
import {
  compositionAssessmentSchema,
  type CompositionCandidate,
} from "../../shared/contracts/composition";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";
import { randomId } from "../lib/crypto";
import { nowIso } from "../lib/time";
import { githubRequest } from "../repositories/github";
import { verifyCombinedChangeRecord } from "./change-record-service";
import { listContracts } from "./contract-registry-service";
import { getSystemSnapshot } from "./system-graph-service";

export interface MergeGroupWebhookPayload {
  action?: string;
  repository?: { id: number; full_name?: string };
  merge_group?: {
    head_sha: string;
    base_sha?: string;
    head_ref?: string;
    constituent_pulls?: Array<{ number: number; head_sha?: string }>;
  };
}

function parsePrNumbersFromRef(headRef?: string): Array<{ number: number; head_sha?: string }> {
  if (!headRef) return [];
  const match = /\/pr-(\d+)(?:-|$)/.exec(headRef);
  return match ? [{ number: Number(match[1]) }] : [];
}

function decodeBase64Json(content: string): unknown {
  const cleaned = content.replace(/\s+/g, "");
  const decoded = new TextDecoder().decode(
    Uint8Array.from(atob(cleaned), (ch) => ch.charCodeAt(0)),
  );
  return JSON.parse(decoded);
}

export async function processMergeGroupEvent(
  env: Env,
  payload: MergeGroupWebhookPayload,
  fetcher: typeof fetch = fetch,
): Promise<{
  eventId: string;
  status: string;
  outcome: string | null;
  compositionId: string | null;
  checkRunId: number | null;
  deduplicated?: boolean;
}> {
  const repoId = payload.repository?.id;
  const mg = payload.merge_group;
  if (!repoId || !mg || !/^[a-f0-9]{40}$/.test(mg.head_sha)) {
    throw new Error("Invalid merge_group webhook payload.");
  }

  const action = payload.action ?? "checks_requested";
  const now = nowIso();

  const existing = await env.DB.prepare(
    "SELECT event_id, status, outcome, composition_id, check_run_id FROM merge_group_events WHERE repository_id=? AND head_sha=?",
  )
    .bind(repoId, mg.head_sha)
    .first<{
      event_id: string;
      status: string;
      outcome: string | null;
      composition_id: string | null;
      check_run_id: number | null;
    }>();

  // Out-of-order / duplicate guard:
  // Never revive a destroyed (CANCELLED) merge group via a delayed checks_requested event.
  if (existing) {
    if (existing.status === "CANCELLED" && action !== "destroyed") {
      return {
        eventId: existing.event_id,
        status: existing.status,
        outcome: existing.outcome,
        compositionId: existing.composition_id,
        checkRunId: existing.check_run_id,
        deduplicated: true,
      };
    }
    if (
      action === "checks_requested" &&
      ["COMPLETED", "FAILED", "ASSESSED", "BLOCKED"].includes(existing.status)
    ) {
      return {
        eventId: existing.event_id,
        status: existing.status,
        outcome: existing.outcome,
        compositionId: existing.composition_id,
        checkRunId: existing.check_run_id,
        deduplicated: true,
      };
    }
  }

  const eventId = existing?.event_id ?? randomId("mge");

  if (action === "destroyed") {
    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, head_ref, action, status, outcome, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repository_id, head_sha) DO UPDATE SET
        action='destroyed', status='CANCELLED', outcome='INSUFFICIENT_EVIDENCE', updated_at=excluded.updated_at`,
    )
      .bind(
        eventId,
        repoId,
        mg.head_sha,
        mg.base_sha ?? null,
        mg.head_ref ?? null,
        "destroyed",
        "CANCELLED",
        "INSUFFICIENT_EVIDENCE",
        now,
        now,
      )
      .run();

    return {
      eventId,
      status: "CANCELLED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: existing?.composition_id ?? null,
      checkRunId: existing?.check_run_id ?? null,
    };
  }

  await env.DB.prepare(
    `INSERT INTO merge_group_events(
      event_id, repository_id, head_sha, base_sha, head_ref, action, status, created_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(repository_id, head_sha) DO UPDATE SET
      action=excluded.action, status='ASSESSING', updated_at=excluded.updated_at`,
  )
    .bind(
      eventId,
      repoId,
      mg.head_sha,
      mg.base_sha ?? null,
      mg.head_ref ?? null,
      action,
      "ASSESSING",
      now,
      now,
    )
    .run();

  const repo = await env.DB.prepare(
    `SELECT r.project_id, r.full_name, r.installation_id, p.owner_user_id
     FROM project_repositories r
     JOIN projects p ON p.id=r.project_id
     JOIN github_installations g ON g.id=r.installation_id
     WHERE r.repository_id=? AND g.suspended=0`,
  )
    .bind(repoId)
    .first<{
      project_id: string;
      full_name: string;
      installation_id: number | null;
      owner_user_id: string;
    }>();

  if (!repo || !repo.installation_id) {
    await env.DB.prepare(
      "UPDATE merge_group_events SET status='BLOCKED', outcome='INSUFFICIENT_EVIDENCE', error_message=?, updated_at=? WHERE event_id=?",
    )
      .bind("Connected GitHub repository installation not found.", nowIso(), eventId)
      .run();
    return {
      eventId,
      status: "BLOCKED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: null,
      checkRunId: null,
    };
  }

  const incompleteReasons: string[] = [];

  // 1. Identify constituent PRs with exact expected revisions
  let constituentPulls: Array<{ number: number; head_sha?: string }> =
    mg.constituent_pulls ?? [];
  if (constituentPulls.length === 0) {
    try {
      const pulls = await githubRequest<
        Array<{ number: number; head?: { sha?: string } }>
      >(
        env,
        repo.installation_id,
        `/repos/${repo.full_name}/commits/${mg.head_sha}/pulls?per_page=100`,
        {},
        fetcher,
      );
      if (Array.isArray(pulls) && pulls.length > 0) {
        constituentPulls = pulls.map((p) => ({
          number: p.number,
          ...(p.head?.sha ? { head_sha: p.head.sha } : {}),
        }));
        if (pulls.length >= 100) {
          incompleteReasons.push(
            "Constituent PR enumeration reached 100 items and may be incomplete.",
          );
        }
      }
    } catch {
      incompleteReasons.push(
        `Failed to enumerate constituent pull requests for ${mg.head_sha}.`,
      );
    }
  }
  if (constituentPulls.length === 0) {
    constituentPulls = parsePrNumbersFromRef(mg.head_ref);
  }
  if (constituentPulls.length === 0) {
    incompleteReasons.push("No constituent pull requests identified for merge group.");
  }

  const contracts = await listContracts(env.DB, repo.owner_user_id, undefined, repo.project_id);
  const contractsWithRaw: Array<EngineeringContractRecord & { rawSpec?: unknown }> = [];
  for (const c of contracts) {
    const verId = c.approvedVersionId ?? c.latestVersionId;
    const verRow = await env.DB.prepare(
      "SELECT raw_spec_json FROM contract_versions WHERE workspace_id=? AND version_id=?",
    )
      .bind(repo.owner_user_id, verId)
      .first<{ raw_spec_json: string }>();
    contractsWithRaw.push({
      ...c,
      ...(verRow ? { rawSpec: JSON.parse(verRow.raw_spec_json) } : {}),
    });
  }

  // 2. Fetch constituent PR metadata, paginated changed files, and contract deltas.
  // Never continue silently with partial candidates if any constituent PR fails.
  const candidates: CompositionCandidate[] = [];
  for (const constituent of constituentPulls) {
    const prNum = constituent.number;
    try {
      const pr = await githubRequest<{ number: number; head: { sha: string } }>(
        env,
        repo.installation_id,
        `/repos/${repo.full_name}/pulls/${prNum}`,
        {},
        fetcher,
      );
      if (constituent.head_sha && pr.head.sha !== constituent.head_sha) {
        incompleteReasons.push(
          `PR #${prNum} head SHA changed (${pr.head.sha}) from merge-group constituent SHA (${constituent.head_sha}).`,
        );
        continue;
      }

      // Paginate changed files completely
      const changedPaths: string[] = [];
      const maxPages = 30;
      let page = 1;
      while (page <= maxPages) {
        const pageFiles = await githubRequest<Array<{ filename: string }>>(
          env,
          repo.installation_id,
          `/repos/${repo.full_name}/pulls/${prNum}/files?per_page=100&page=${page}`,
          {},
          fetcher,
        );
        if (!Array.isArray(pageFiles)) {
          incompleteReasons.push(`Invalid file list response for PR #${prNum} page ${page}.`);
          break;
        }
        for (const f of pageFiles) {
          if (f.filename) changedPaths.push(f.filename);
        }
        if (pageFiles.length < 100) break;
        if (page === maxPages) {
          incompleteReasons.push(`Changed files for PR #${prNum} exceeded ${maxPages} pages.`);
          break;
        }
        page += 1;
      }

      if (changedPaths.length === 0) {
        incompleteReasons.push(`PR #${prNum} returned no changed files.`);
        continue;
      }

      const contractDeltas: CompositionCandidate["contractDeltas"] = [];
      for (const c of contractsWithRaw) {
        if (c.sourcePath && changedPaths.includes(c.sourcePath)) {
          try {
            const fileData = await githubRequest<{ content: string; encoding: string }>(
              env,
              repo.installation_id,
              `/repos/${repo.full_name}/contents/${c.sourcePath.split("/").map(encodeURIComponent).join("/")}?ref=${pr.head.sha}`,
              {},
              fetcher,
            );
            if (fileData.encoding !== "base64") {
              incompleteReasons.push(
                `Contract source ${c.sourcePath} at ${pr.head.sha} returned unsupported encoding.`,
              );
              continue;
            }
            contractDeltas.push({
              contractId: c.contractId,
              contractName: c.name,
              candidateSpec: decodeBase64Json(fileData.content),
            });
          } catch {
            incompleteReasons.push(
              `Failed to retrieve or parse contract ${c.sourcePath} for PR #${prNum} at ${pr.head.sha}.`,
            );
          }
        }
      }

      candidates.push({
        changeId: `pr_${prNum}`,
        headCommit: pr.head.sha,
        changedPaths: [...new Set(changedPaths)],
        contractDeltas,
      });
    } catch {
      incompleteReasons.push(`Failed to retrieve constituent PR #${prNum} details.`);
    }
  }

  if (candidates.length !== constituentPulls.length) {
    incompleteReasons.push(
      `Retrieved ${candidates.length} of ${constituentPulls.length} constituent PRs.`,
    );
  }

  // 3. Independently validate combined-revision ChangeRecord (never trust raw outcome column)
  const combinedVerification = await verifyCombinedChangeRecord(
    env.DB,
    repo.owner_user_id,
    repo.project_id,
    mg.head_sha,
  );

  let outcome: "SATISFIED" | "VIOLATION" | "INSUFFICIENT_EVIDENCE" | "AUTHORIZED_EXCEPTION" =
    "INSUFFICIENT_EVIDENCE";
  let compositionId: string | null = null;
  let summaryText =
    incompleteReasons.length > 0
      ? incompleteReasons.join(" ")
      : combinedVerification.reason;

  if (candidates.length > 0) {
    let snapshot;
    try {
      snapshot = await getSystemSnapshot(env.DB, repo.owner_user_id, undefined, repo.project_id);
    } catch {
      snapshot = null;
    }

    const assessment = compositionAssessmentSchema.parse(
      assessComposition({
        workspaceId: repo.owner_user_id,
        repositoryId: repo.project_id,
        mergeGroupCommit: mg.head_sha,
        baseCommit: mg.base_sha ?? null,
        candidates,
        baseContracts: contractsWithRaw,
        snapshot,
        combinedVerified: combinedVerification.verified && incompleteReasons.length === 0,
        incompleteCoverageReasons: incompleteReasons,
        createdAt: nowIso(),
      }),
    );

    compositionId = assessment.compositionId;
    outcome = assessment.outcome;
    if (assessment.conflicts.length > 0) {
      summaryText = `Detected ${assessment.conflicts.length} composition conflict(s): ${assessment.conflicts.map((c) => c.description).join(" | ")}`;
    } else if (incompleteReasons.length > 0) {
      summaryText = `Incomplete merge-group coverage: ${incompleteReasons.join(" ")}`;
    } else if (outcome === "SATISFIED") {
      summaryText = `Combined revision ${mg.head_sha} verified via ${combinedVerification.assessmentId} with zero conflicts.`;
    } else {
      summaryText = combinedVerification.reason;
    }

    await env.DB.prepare(
      `INSERT INTO composition_assessments(
        composition_id, workspace_id, repository_id, merge_group_commit, base_commit, outcome, assessment_json, created_at
      ) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id, composition_id) DO UPDATE SET
        outcome=excluded.outcome,
        assessment_json=excluded.assessment_json`,
    )
      .bind(
        assessment.compositionId,
        repo.owner_user_id,
        repo.project_id,
        mg.head_sha,
        mg.base_sha ?? null,
        assessment.outcome,
        JSON.stringify(assessment),
        nowIso(),
      )
      .run();
  }

  const conclusion =
    outcome === "SATISFIED" || outcome === "AUTHORIZED_EXCEPTION"
      ? "success"
      : outcome === "VIOLATION"
        ? "failure"
        : "action_required";
  const finalStatus =
    outcome === "SATISFIED" || outcome === "AUTHORIZED_EXCEPTION"
      ? "COMPLETED"
      : outcome === "VIOLATION"
        ? "FAILED"
        : "BLOCKED";

  let checkRunId: number | null = null;
  try {
    const checkRes = await githubRequest<{ id: number }>(
      env,
      repo.installation_id,
      `/repos/${repo.full_name}/check-runs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Traceyard Merge Group Assurance",
          head_sha: mg.head_sha,
          status: "completed",
          conclusion,
          external_id: compositionId ?? eventId,
          output: {
            title: `Traceyard Merge Group: ${outcome}`,
            summary: summaryText,
          },
        }),
      },
      fetcher,
    );
    checkRunId = checkRes.id ?? null;
  } catch {
    // Preserve assessment state even if check-run API fails
  }

  await env.DB.prepare(
    `UPDATE merge_group_events
     SET status=?, outcome=?, composition_id=?, constituent_prs_json=?, check_run_id=?, error_message=?, updated_at=?
     WHERE event_id=?`,
  )
    .bind(
      finalStatus,
      outcome,
      compositionId,
      JSON.stringify(constituentPulls.map((p) => p.number)),
      checkRunId,
      incompleteReasons.length > 0 ? incompleteReasons.join(" ") : null,
      nowIso(),
      eventId,
    )
    .run();

  return {
    eventId,
    status: finalStatus,
    outcome,
    compositionId,
    checkRunId,
  };
}
