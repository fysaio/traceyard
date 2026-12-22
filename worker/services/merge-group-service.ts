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
    base_ref?: string;
    head_commit?: { id?: string; message?: string };
  };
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
  membershipComplete?: boolean;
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
    "SELECT event_id, status, outcome, composition_id, check_run_id, membership_complete FROM merge_group_events WHERE repository_id=? AND head_sha=?",
  )
    .bind(repoId, mg.head_sha)
    .first<{
      event_id: string;
      status: string;
      outcome: string | null;
      composition_id: string | null;
      check_run_id: number | null;
      membership_complete: number;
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
        membershipComplete: Boolean(existing.membership_complete),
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
        membershipComplete: Boolean(existing.membership_complete),
        deduplicated: true,
      };
    }
  }

  const eventId = existing?.event_id ?? randomId("mge");

  if (action === "destroyed") {
    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, head_ref, action, status, outcome, membership_complete, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,0,?,?)
      ON CONFLICT(repository_id, head_sha) DO UPDATE SET
        action='destroyed', status='CANCELLED', outcome='INSUFFICIENT_EVIDENCE', membership_complete=0, updated_at=excluded.updated_at`,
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
      membershipComplete: false,
    };
  }

  await env.DB.prepare(
    `INSERT INTO merge_group_events(
      event_id, repository_id, head_sha, base_sha, head_ref, action, status, membership_complete, created_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,0,?,?)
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
      membershipComplete: false,
    };
  }

  const incompleteReasons: string[] = [];

  // 1. Verify exact commit range via GitHub compare(base_sha...head_sha)
  let rangeCommits: Array<{ sha: string; parents?: Array<{ sha: string }> }> = [];
  if (!mg.base_sha || !/^[a-f0-9]{40}$/.test(mg.base_sha)) {
    incompleteReasons.push(
      "merge_group.base_sha is missing; cannot verify complete constituent commit membership.",
    );
  } else {
    try {
      const cmp = await githubRequest<{
        total_commits?: number;
        commits?: Array<{ sha: string; parents?: Array<{ sha: string }> }>;
      }>(
        env,
        repo.installation_id,
        `/repos/${repo.full_name}/compare/${mg.base_sha}...${mg.head_sha}`,
        {},
        fetcher,
      );
      if (!Array.isArray(cmp.commits) || cmp.commits.length === 0) {
        incompleteReasons.push(
          `GitHub compare ${mg.base_sha}...${mg.head_sha} returned no commits.`,
        );
      } else {
        rangeCommits = cmp.commits;
        if (typeof cmp.total_commits === "number" && cmp.total_commits > cmp.commits.length) {
          incompleteReasons.push(
            `GitHub compare was truncated (${cmp.commits.length} of ${cmp.total_commits} commits returned).`,
          );
        }
      }
    } catch {
      incompleteReasons.push(
        `Failed to retrieve commit comparison ${mg.base_sha}...${mg.head_sha}.`,
      );
    }
  }

  // 2. Enumerate associated PRs from GitHub (never trust head_ref alone)
  let associatedPulls: Array<{ number: number; head?: { sha?: string } }> = [];
  try {
    const pulls = await githubRequest<Array<{ number: number; head?: { sha?: string } }>>(
      env,
      repo.installation_id,
      `/repos/${repo.full_name}/commits/${mg.head_sha}/pulls?per_page=100`,
      {},
      fetcher,
    );
    if (!Array.isArray(pulls) || pulls.length === 0) {
      incompleteReasons.push(
        `GitHub returned no associated pull requests for merge_group commit ${mg.head_sha}.`,
      );
    } else {
      associatedPulls = pulls;
      if (pulls.length >= 100) {
        incompleteReasons.push(
          "Associated pull request enumeration reached 100 items and may be incomplete.",
        );
      }
    }
  } catch {
    incompleteReasons.push(
      `Failed to enumerate associated pull requests for ${mg.head_sha}.`,
    );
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

  // 3. Fetch constituent PR metadata, commits, paginated changed files, and contract deltas.
  const candidates: CompositionCandidate[] = [];
  const coveredCommitShas = new Set<string>();
  const rangeCommitSet = new Set(rangeCommits.map((c) => c.sha));

  for (const assoc of associatedPulls) {
    const prNum = assoc.number;
    try {
      const pr = await githubRequest<{ number: number; head: { sha: string } }>(
        env,
        repo.installation_id,
        `/repos/${repo.full_name}/pulls/${prNum}`,
        {},
        fetcher,
      );
      if (assoc.head?.sha && pr.head.sha !== assoc.head.sha) {
        incompleteReasons.push(
          `PR #${prNum} head SHA changed (${pr.head.sha}) from associated PR SHA (${assoc.head.sha}).`,
        );
        continue;
      }
      if (rangeCommits.length > 0 && !rangeCommitSet.has(pr.head.sha)) {
        incompleteReasons.push(
          `PR #${prNum} head SHA (${pr.head.sha}) is not in merge-group commit range ${mg.base_sha}...${mg.head_sha}; PR advanced after merge-group creation.`,
        );
        continue;
      }
      coveredCommitShas.add(pr.head.sha);

      // Fetch PR commits to prove commit-range membership coverage
      try {
        const prCommits = await githubRequest<Array<{ sha: string }>>(
          env,
          repo.installation_id,
          `/repos/${repo.full_name}/pulls/${prNum}/commits?per_page=100`,
          {},
          fetcher,
        );
        if (!Array.isArray(prCommits)) {
          incompleteReasons.push(`Invalid commit list response for PR #${prNum}.`);
        } else {
          for (const pc of prCommits) {
            if (pc.sha) coveredCommitShas.add(pc.sha);
          }
          if (prCommits.length >= 100) {
            incompleteReasons.push(`PR #${prNum} commit list reached 100 items and may be truncated.`);
          }
        }
      } catch {
        incompleteReasons.push(`Failed to retrieve commits for PR #${prNum}.`);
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

  if (candidates.length !== associatedPulls.length) {
    incompleteReasons.push(
      `Retrieved ${candidates.length} of ${associatedPulls.length} associated PRs.`,
    );
  }

  // 4. Verify every non-merge commit in base_sha...head_sha is accounted for by discovered PRs
  if (rangeCommits.length > 0 && associatedPulls.length > 0) {
    const unaccounted = rangeCommits
      .filter((c) => {
        const isMergeCommit = (c.parents?.length ?? 0) >= 2 || c.sha === mg.head_sha;
        return !isMergeCommit && !coveredCommitShas.has(c.sha);
      })
      .map((c) => c.sha);
    if (unaccounted.length > 0) {
      incompleteReasons.push(
        `Merge group contains ${unaccounted.length} unaccounted commit(s) not covered by associated PRs: ${unaccounted.slice(0, 3).join(", ")}.`,
      );
    }
  }

  let snapshot;
  try {
    snapshot = await getSystemSnapshot(env.DB, repo.owner_user_id, undefined, repo.project_id);
  } catch {
    snapshot = null;
  }
  if (!snapshot) {
    incompleteReasons.push(
      "Required project system snapshot is unavailable; graph analysis cannot be skipped.",
    );
  } else if (snapshot.coverage?.truncated) {
    incompleteReasons.push(
      "Project system snapshot is truncated; complete graph analysis is unavailable.",
    );
  }

  const membershipComplete = incompleteReasons.length === 0 && candidates.length > 0;

  // 5. Independently validate combined-revision ChangeRecord (never trust raw outcome column)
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
    const assessment = compositionAssessmentSchema.parse(
      assessComposition({
        workspaceId: repo.owner_user_id,
        repositoryId: repo.project_id,
        mergeGroupCommit: mg.head_sha,
        baseCommit: mg.base_sha ?? null,
        candidates,
        baseContracts: contractsWithRaw,
        snapshot,
        combinedVerified: combinedVerification.verified && membershipComplete,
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
     SET status=?, outcome=?, composition_id=?, constituent_prs_json=?, candidates_json=?, membership_complete=?, check_run_id=?, error_message=?, updated_at=?
     WHERE event_id=?`,
  )
    .bind(
      finalStatus,
      outcome,
      compositionId,
      JSON.stringify(associatedPulls.map((p) => p.number)),
      candidates.length > 0 ? JSON.stringify(candidates) : null,
      membershipComplete ? 1 : 0,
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
    membershipComplete,
  };
}
