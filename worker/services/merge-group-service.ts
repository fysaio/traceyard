import { assessComposition, type AggregateContractDelta } from "../../packages/core/src/composition-engine.mjs";
import { compositionAssessmentSchema } from "../../shared/contracts/composition";
import type { CompositionAssessment } from "../../shared/contracts/composition";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";
import type { ChangeSet } from "../../shared/contracts/impact-analysis";
import { randomId } from "../lib/crypto";
import { nowIso } from "../lib/time";
import { githubRequest, installationAccessToken } from "../repositories/github";
import {
  createChangeAssessment,
  verifyCombinedChangeRecord,
  type AuthoritativeAggregateDiffManifest,
} from "./change-record-service";
import { listContracts } from "./contract-registry-service";
import {
  createBlobFetchBudget,
  fetchAggregateTreeDiff,
  fetchImmutableGitBlob,
  type AggregateTreeDiffEntry,
  type GitTreeEntry,
} from "./git-tree-diff-service";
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

const SHA40_RE = /^[a-f0-9]{40}$/;
const UNREGISTERED_CONTRACT_PATH_RE =
  /(?:^|\/)(?:openapi|swagger|asyncapi)\.(?:json|ya?ml)$|\.schema\.json$|\.proto$|\.graphqls?$|schema\.sql$/i;

function parseJsonSpec(text: string | null): { ok: true; spec: unknown } | { ok: false; reason: string } {
  if (!text) return { ok: false, reason: "Specification blob is empty or binary." };
  try {
    return { ok: true, spec: JSON.parse(text) };
  } catch (err) {
    return {
      ok: false,
      reason: `Contract JSON parse failed: ${err instanceof Error ? err.message : "invalid JSON"}`,
    };
  }
}

async function upsertGitHubCheckRun(
  env: Env,
  installationId: number,
  fullName: string,
  existingCheckRunId: number | null,
  body: {
    head_sha: string;
    status: "in_progress" | "completed";
    conclusion?: "success" | "failure" | "action_required" | "cancelled";
    external_id: string;
    output: { title: string; summary: string };
  },
  fetcher: typeof fetch,
): Promise<number | null> {
  try {
    if (existingCheckRunId) {
      const updated = await githubRequest<{ id?: number }>(
        env,
        installationId,
        `/repos/${fullName}/check-runs/${existingCheckRunId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        fetcher,
      );
      return updated?.id ?? existingCheckRunId;
    }
    const created = await githubRequest<{ id?: number }>(
      env,
      installationId,
      `/repos/${fullName}/check-runs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Traceyard Merge Group Assurance",
          ...body,
        }),
      },
      fetcher,
    );
    return created?.id ?? null;
  } catch {
    return existingCheckRunId;
  }
}

type PersistedMergeGroupState = { status: string; outcome: string | null; check_run_id: number | null };

function checkRunBodyForPersistedMergeGroup(
  state: PersistedMergeGroupState,
  headSha: string,
  externalId: string,
): Parameters<typeof upsertGitHubCheckRun>[4] {
  if (state.status === "CANCELLED") {
    return {
      head_sha: headSha, status: "completed", conclusion: "cancelled", external_id: externalId,
      output: { title: "Traceyard Merge Group: Cancelled", summary: `Merge group for ${headSha} was cancelled.` },
    };
  }
  if (state.status === "COMPLETED" && (state.outcome === "SATISFIED" || state.outcome === "AUTHORIZED_EXCEPTION")) {
    return {
      head_sha: headSha, status: "completed", conclusion: "success", external_id: externalId,
      output: { title: `Traceyard Merge Group: ${state.outcome}`, summary: `Aggregate revision ${headSha} was accepted by the persisted ${state.outcome} outcome.` },
    };
  }
  if (state.status === "FAILED" && state.outcome === "VIOLATION") {
    return {
      head_sha: headSha, status: "completed", conclusion: "failure", external_id: externalId,
      output: { title: "Traceyard Merge Group: VIOLATION", summary: `Aggregate revision ${headSha} was persisted with an engineering violation.` },
    };
  }
  if (state.status === "BLOCKED" || state.outcome === "INSUFFICIENT_EVIDENCE") {
    return {
      head_sha: headSha, status: "completed", conclusion: "action_required", external_id: externalId,
      output: { title: "Traceyard Merge Group: INSUFFICIENT_EVIDENCE", summary: `Aggregate revision ${headSha} remains blocked because evidence is insufficient.` },
    };
  }
  return {
    head_sha: headSha, status: "in_progress", external_id: externalId,
    output: { title: "Traceyard Merge Group: Assessing", summary: `Aggregate revision ${headSha} remains under assessment.` },
  };
}

async function fetchOptionalPrAttribution(
  env: Env,
  installationId: number,
  fullName: string,
  headSha: string,
  fetcher: typeof fetch,
): Promise<{ available: boolean; pullNumbers: number[] }> {
  try {
    const pulls = await githubRequest<Array<{ number: number }>>(
      env,
      installationId,
      `/repos/${fullName}/commits/${headSha}/pulls?per_page=100`,
      {},
      fetcher,
    );
    if (!Array.isArray(pulls)) return { available: false, pullNumbers: [] };
    return {
      available: true,
      pullNumbers: pulls.map((p) => p.number).filter((n) => Number.isInteger(n)),
    };
  } catch {
    return { available: false, pullNumbers: [] };
  }
}

async function deriveContractDeltasFromTree(
  fetcher: typeof fetch,
  repository: string,
  token: string,
  contracts: Array<EngineeringContractRecord & { rawSpec?: unknown }>,
  baseManifest: Map<string, GitTreeEntry>,
  headManifest: Map<string, GitTreeEntry>,
  diffEntries: AggregateTreeDiffEntry[],
  maxConcurrency = 5,
): Promise<{
  contractDeltas: AggregateContractDelta[];
  coverageLimitations: string[];
}> {
  const contractDeltas: AggregateContractDelta[] = [];
  const coverageLimitations: string[] = [];
  const diffByPath = new Map(diffEntries.map((e) => [e.path, e]));
  const registeredPaths = new Set<string>();
  const blobBudget = createBlobFetchBudget();
  const tasks: Array<() => Promise<void>> = [];

  for (const contract of contracts) {
    if (!contract.sourcePath) continue;
    registeredPaths.add(contract.sourcePath);

    const diffEntry = diffByPath.get(contract.sourcePath);
    if (!diffEntry) continue;

    if (diffEntry.isSymlink || diffEntry.isSubmodule) {
      coverageLimitations.push(
        `Registered contract "${contract.name}" at "${contract.sourcePath}" is a symlink or submodule and cannot be inspected safely.`,
      );
      continue;
    }

    const baseEntry = baseManifest.get(contract.sourcePath) ?? null;
    const headEntry = headManifest.get(contract.sourcePath) ?? null;

    // Deleted path: check for unambiguous 1:1 rename (identical blob SHA in added entries)
    if (baseEntry && !headEntry) {
      const shaMatches = diffEntries.filter(
        (e) =>
          e.changeType === "added" &&
          !e.isSymlink &&
          !e.isSubmodule &&
          e.headSha === baseEntry.sha,
      );
      if (shaMatches.length === 1) {
        const renamedEntry = shaMatches[0]!;
        registeredPaths.add(renamedEntry.path);
        contractDeltas.push({
          contractId: contract.contractId,
          contractName: contract.name,
          contractType: contract.contractType,
          sourcePath: renamedEntry.path,
          changeKind: "renamed",
          identityPreserved: true,
        });
        continue;
      }
      if (shaMatches.length > 1) {
        coverageLimitations.push(
          `Registered contract "${contract.name}" at "${contract.sourcePath}" had ambiguous rename candidates (${shaMatches.length} identical blobs).`,
        );
      }
      contractDeltas.push({
        contractId: contract.contractId,
        contractName: contract.name,
        contractType: contract.contractType,
        sourcePath: contract.sourcePath,
        changeKind: "deleted",
      });
      continue;
    }

    // Added contract
    if (!baseEntry && headEntry) {
      tasks.push(async () => {
        const headBlob = await fetchImmutableGitBlob(fetcher, repository, headEntry.sha, {
          token,
          budget: blobBudget,
        });
        if (!headBlob.ok || headBlob.isBinary || headBlob.isLfsPointer) {
          coverageLimitations.push(
            `Added contract "${contract.name}" at "${contract.sourcePath}" could not be read (${!headBlob.ok ? headBlob.errorMessage : headBlob.isLfsPointer ? "Git LFS pointer" : "binary file"}).`,
          );
          return;
        }
        const parsedHead = parseJsonSpec(headBlob.text);
        if (!parsedHead.ok) {
          coverageLimitations.push(`Added contract "${contract.name}": ${parsedHead.reason}`);
          return;
        }
        contractDeltas.push({
          contractId: contract.contractId,
          contractName: contract.name,
          contractType: contract.contractType,
          sourcePath: contract.sourcePath ?? undefined,
          changeKind: "added",
          headSpec: parsedHead.spec,
        });
      });
      continue;
    }

    // Modified contract: read BOTH base and head by immutable blob SHA
    if (baseEntry && headEntry) {
      if (contract.contractType !== "openapi") {
        coverageLimitations.push(
          `Modified contract "${contract.name}" (${contract.contractType}) has no compatibility adapter.`,
        );
        contractDeltas.push({
          contractId: contract.contractId,
          contractName: contract.name,
          contractType: contract.contractType,
          sourcePath: contract.sourcePath,
          changeKind: "modified",
          unsupportedReason: `Contract type "${contract.contractType}" is unsupported.`,
        });
        continue;
      }

      tasks.push(async () => {
        const [baseBlob, headBlob] = await Promise.all([
          fetchImmutableGitBlob(fetcher, repository, baseEntry.sha, { token, budget: blobBudget }),
          fetchImmutableGitBlob(fetcher, repository, headEntry.sha, { token, budget: blobBudget }),
        ]);

        if (!baseBlob.ok || baseBlob.isBinary || baseBlob.isLfsPointer) {
          coverageLimitations.push(
            `Base revision of contract "${contract.name}" at ${baseEntry.sha} could not be read (${!baseBlob.ok ? baseBlob.errorMessage : baseBlob.isLfsPointer ? "Git LFS pointer" : "binary file"}).`,
          );
          return;
        }
        if (!headBlob.ok || headBlob.isBinary || headBlob.isLfsPointer) {
          coverageLimitations.push(
            `Head revision of contract "${contract.name}" at ${headEntry.sha} could not be read (${!headBlob.ok ? headBlob.errorMessage : headBlob.isLfsPointer ? "Git LFS pointer" : "binary file"}).`,
          );
          return;
        }

        const parsedBase = parseJsonSpec(baseBlob.text);
        const parsedHead = parseJsonSpec(headBlob.text);
        if (!parsedBase.ok || !parsedHead.ok) {
          coverageLimitations.push(
            `Contract "${contract.name}" could not be parsed: ${!parsedBase.ok ? parsedBase.reason : !parsedHead.ok ? parsedHead.reason : ""}`,
          );
          return;
        }

        contractDeltas.push({
          contractId: contract.contractId,
          contractName: contract.name,
          contractType: contract.contractType,
          sourcePath: contract.sourcePath ?? undefined,
          changeKind: "modified",
          baseSpec: parsedBase.spec,
          headSpec: parsedHead.spec,
        });
      });
    }
  }

  for (let i = 0; i < tasks.length; i += maxConcurrency) {
    await Promise.all(tasks.slice(i, i + maxConcurrency).map((fn) => fn()));
  }

  // Flag unregistered contract-like surfaces so they never silently disappear from coverage accounting
  for (const entry of diffEntries) {
    if (registeredPaths.has(entry.path)) continue;
    if (UNREGISTERED_CONTRACT_PATH_RE.test(entry.path)) {
      coverageLimitations.push(
        `Unregistered contract-like surface modified at "${entry.path}"; register contract or add coverage.`,
      );
    }
  }

  return { contractDeltas, coverageLimitations };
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
  assessmentId: string | null;
  checkRunId: number | null;
  treeComplete: boolean;
  deduplicated?: boolean;
}> {
  const repoId = payload.repository?.id;
  const mg = payload.merge_group;
  if (!repoId || !mg || !SHA40_RE.test(mg.head_sha)) {
    throw new Error("Invalid merge_group webhook payload.");
  }

  const action = payload.action ?? "checks_requested";
  const now = nowIso();

  const existing = await env.DB.prepare(
    `SELECT event_id, status, outcome, composition_id, assessment_id, check_run_id, tree_complete
     FROM merge_group_events WHERE repository_id=? AND head_sha=?`,
  )
    .bind(repoId, mg.head_sha)
    .first<{
      event_id: string;
      status: string;
      outcome: string | null;
      composition_id: string | null;
      assessment_id: string | null;
      check_run_id: number | null;
      tree_complete: number;
    }>();

  // Terminal-state guard: never revive a destroyed (CANCELLED) merge group.
  if (existing && existing.status === "CANCELLED" && action !== "destroyed") {
    return {
      eventId: existing.event_id,
      status: existing.status,
      outcome: existing.outcome,
      compositionId: existing.composition_id,
      assessmentId: existing.assessment_id,
      checkRunId: existing.check_run_id,
      treeComplete: Boolean(existing.tree_complete),
      deduplicated: true,
    };
  }

  // Only deduplicate terminal COMPLETED / FAILED states; pending/ASSESSING can be re-evaluated.
  if (
    existing &&
    action === "checks_requested" &&
    ["COMPLETED", "FAILED"].includes(existing.status)
  ) {
    return {
      eventId: existing.event_id,
      status: existing.status,
      outcome: existing.outcome,
      compositionId: existing.composition_id,
      assessmentId: existing.assessment_id,
      checkRunId: existing.check_run_id,
      treeComplete: Boolean(existing.tree_complete),
      deduplicated: true,
    };
  }

  const eventId = existing?.event_id ?? randomId("mge");

  if (action === "destroyed") {
    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, head_ref, action, status, outcome,
        membership_complete, tree_complete, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,0,0,?,?)
      ON CONFLICT(repository_id, head_sha) DO UPDATE SET
        action='destroyed', status='CANCELLED', outcome='INSUFFICIENT_EVIDENCE',
        membership_complete=0, tree_complete=0, updated_at=excluded.updated_at`,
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

    let checkRunId = existing?.check_run_id ?? null;
    if (checkRunId) {
      const repoForCancel = await env.DB.prepare(
        `SELECT r.full_name, r.installation_id
         FROM project_repositories r
         JOIN github_installations g ON g.id=r.installation_id
         WHERE r.repository_id=? AND g.suspended=0`,
      )
        .bind(repoId)
        .first<{ full_name: string; installation_id: number | null }>();
      if (repoForCancel?.installation_id) {
        checkRunId = await upsertGitHubCheckRun(
          env,
          repoForCancel.installation_id,
          repoForCancel.full_name,
          checkRunId,
          {
            head_sha: mg.head_sha,
            status: "completed",
            conclusion: "cancelled",
            external_id: existing?.composition_id ?? eventId,
            output: {
              title: "Traceyard Merge Group: Cancelled",
              summary: `Merge group for ${mg.head_sha} was destroyed before completion.`,
            },
          },
          fetcher,
        );
      }
    }

    return {
      eventId,
      status: "CANCELLED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: existing?.composition_id ?? null,
      assessmentId: existing?.assessment_id ?? null,
      checkRunId,
      treeComplete: false,
    };
  }

  await env.DB.prepare(
    `INSERT INTO merge_group_events(
      event_id, repository_id, head_sha, base_sha, head_ref, action, status,
      membership_complete, tree_complete, created_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,0,0,?,?)
    ON CONFLICT(repository_id, head_sha) DO UPDATE SET
      action=excluded.action,
      base_sha=COALESCE(excluded.base_sha, merge_group_events.base_sha),
      status='ASSESSING',
      updated_at=excluded.updated_at
    WHERE merge_group_events.status != 'CANCELLED'`,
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
      "UPDATE merge_group_events SET status='BLOCKED', outcome='INSUFFICIENT_EVIDENCE', error_message=?, updated_at=? WHERE event_id=? AND status != 'CANCELLED'",
    )
      .bind("Connected GitHub repository installation not found.", nowIso(), eventId)
      .run();
    return {
      eventId,
      status: "BLOCKED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: null,
      assessmentId: existing?.assessment_id ?? null,
      checkRunId: existing?.check_run_id ?? null,
      treeComplete: false,
    };
  }

  let checkRunId = existing?.check_run_id ?? null;

  if (!mg.base_sha || !SHA40_RE.test(mg.base_sha)) {
    const errMsg = "merge_group.base_sha is missing or invalid; cannot compute authoritative aggregate tree diff.";
    checkRunId = await upsertGitHubCheckRun(
      env,
      repo.installation_id,
      repo.full_name,
      checkRunId,
      {
        head_sha: mg.head_sha,
        status: "completed",
        conclusion: "action_required",
        external_id: eventId,
        output: { title: "Traceyard Merge Group: INSUFFICIENT_EVIDENCE", summary: errMsg },
      },
      fetcher,
    );
    await env.DB.prepare(
      "UPDATE merge_group_events SET status='BLOCKED', outcome='INSUFFICIENT_EVIDENCE', check_run_id=?, error_message=?, updated_at=? WHERE event_id=? AND status != 'CANCELLED'",
    )
      .bind(checkRunId, errMsg, nowIso(), eventId)
      .run();
    return {
      eventId,
      status: "BLOCKED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: null,
      assessmentId: existing?.assessment_id ?? null,
      checkRunId,
      treeComplete: false,
    };
  }

  // 1. Obtain installation token & compute authoritative aggregate Git-tree diff
  let token: string;
  try {
    token = await installationAccessToken(env, repo.installation_id, fetcher);
  } catch {
    const errMsg = "Failed to acquire GitHub installation token for aggregate tree diff.";
    await env.DB.prepare(
      "UPDATE merge_group_events SET status='BLOCKED', outcome='INSUFFICIENT_EVIDENCE', error_message=?, updated_at=? WHERE event_id=? AND status != 'CANCELLED'",
    )
      .bind(errMsg, nowIso(), eventId)
      .run();
    return {
      eventId,
      status: "BLOCKED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: null,
      assessmentId: existing?.assessment_id ?? null,
      checkRunId,
      treeComplete: false,
    };
  }

  const treeDiff = await fetchAggregateTreeDiff(
    fetcher,
    repo.full_name,
    mg.base_sha,
    mg.head_sha,
    { token },
  );

  if (!treeDiff.complete) {
    checkRunId = await upsertGitHubCheckRun(
      env,
      repo.installation_id,
      repo.full_name,
      checkRunId,
      {
        head_sha: mg.head_sha,
        status: "completed",
        conclusion: "action_required",
        external_id: eventId,
        output: {
          title: "Traceyard Merge Group: INSUFFICIENT_EVIDENCE",
          summary: `Aggregate tree enumeration incomplete (${treeDiff.errorCode}): ${treeDiff.errorMessage}`,
        },
      },
      fetcher,
    );
    await env.DB.prepare(
      `UPDATE merge_group_events
       SET status='BLOCKED', outcome='INSUFFICIENT_EVIDENCE', tree_complete=0, check_run_id=?, error_message=?, updated_at=?
       WHERE event_id=? AND status != 'CANCELLED'`,
    )
      .bind(checkRunId, treeDiff.errorMessage, nowIso(), eventId)
      .run();
    return {
      eventId,
      status: "BLOCKED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: null,
      assessmentId: existing?.assessment_id ?? null,
      checkRunId,
      treeComplete: false,
    };
  }

  const persistedManifest: AuthoritativeAggregateDiffManifest = {
    baseSha: treeDiff.baseSha,
    headSha: treeDiff.headSha,
    baseTreeSha: treeDiff.baseTreeSha,
    headTreeSha: treeDiff.headTreeSha,
    diffFingerprint: treeDiff.diffFingerprint,
    changedPaths: treeDiff.changedPaths,
  };

  // Optional PR attribution metadata (never blocks or gates aggregate assurance)
  const prAttribution = await fetchOptionalPrAttribution(
    env,
    repo.installation_id,
    repo.full_name,
    mg.head_sha,
    fetcher,
  );

  await env.DB.prepare(
    `UPDATE merge_group_events
     SET base_tree_sha=?, head_tree_sha=?, diff_fingerprint=?, aggregate_diff_json=?, tree_complete=1,
         pr_attribution_json=?, constituent_prs_json=?, updated_at=?
     WHERE event_id=? AND status != 'CANCELLED'`,
  )
    .bind(
      treeDiff.baseTreeSha,
      treeDiff.headTreeSha,
      treeDiff.diffFingerprint,
      JSON.stringify({
        ...persistedManifest,
        entries: treeDiff.entries,
        coverageLimitations: treeDiff.coverageLimitations,
      }),
      JSON.stringify(prAttribution),
      JSON.stringify(prAttribution.pullNumbers),
      nowIso(),
      eventId,
    )
    .run();

  // 2. Load project-scoped contracts and derive contract deltas from base/head immutable blobs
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

  const { contractDeltas, coverageLimitations: contractLimitations } =
    await deriveContractDeltasFromTree(
      fetcher,
      repo.full_name,
      token,
      contractsWithRaw,
      treeDiff.baseManifest,
      treeDiff.headManifest,
      treeDiff.entries,
    );

  // 3. Load mandatory project-scoped SystemSnapshot
  let snapshot;
  try {
    snapshot = await getSystemSnapshot(env.DB, repo.owner_user_id, undefined, repo.project_id);
  } catch {
    snapshot = null;
  }

  const incompleteReasons: string[] = [];
  if (!snapshot) {
    incompleteReasons.push(
      "Required project system snapshot is unavailable; graph analysis cannot be skipped.",
    );
  } else if (snapshot.coverage?.truncated) {
    incompleteReasons.push(
      "Project system snapshot is truncated; complete graph analysis is unavailable.",
    );
  }

  const allCoverageLimitations = [
    ...treeDiff.coverageLimitations,
    ...contractLimitations,
    ...(treeDiff.changedPaths.length === 0
      ? [
          "Aggregate diff contains zero changed paths; empty merge-group diffs fail closed without an explicit no-op policy.",
        ]
      : []),
  ];

  // 4. Build authoritative aggregate ChangeSet & create/reuse ChangeRecord assessment
  let assessmentId = existing?.assessment_id ?? null;
  const aggregateChangeSet: ChangeSet | null =
    treeDiff.changedPaths.length > 0
      ? {
          changeId: `chg_mg_${mg.head_sha.slice(0, 12)}`,
          repositoryId: repo.project_id,
          githubRepoId: repoId,
          baseCommit: mg.base_sha,
          headCommit: mg.head_sha,
          baseTreeSha: treeDiff.baseTreeSha,
          headTreeSha: treeDiff.headTreeSha,
          mergeGroupCommit: mg.head_sha,
          aggregateDiffFingerprint: treeDiff.diffFingerprint,
          isProvisionalLocal: false,
          changedPaths: treeDiff.changedPaths,
          source: "merge_group",
        }
      : null;

  if (!assessmentId) {
    // Check if an authoritative ChangeRecord already exists for this commit + fingerprint
    const existingCr = await env.DB.prepare(
      `SELECT assessment_id FROM change_records
       WHERE workspace_id=? AND project_id=? AND candidate_commit=? AND aggregate_diff_fingerprint=?
         AND superseded_by_assessment_id IS NULL
       ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(repo.owner_user_id, repo.project_id, mg.head_sha, treeDiff.diffFingerprint)
      .first<{ assessment_id: string }>();

    if (existingCr) {
      assessmentId = existingCr.assessment_id;
    } else if (snapshot && !snapshot.coverage?.truncated && aggregateChangeSet) {
      const createdRecord = await createChangeAssessment(
        env.DB,
        repo.owner_user_id,
        "merge_group_webhook",
        {
          snapshotId: snapshot.snapshotId,
          projectId: repo.project_id,
          changeSet: aggregateChangeSet,
          aggregateBinding: {
            baseSha: treeDiff.baseSha,
            headSha: treeDiff.headSha,
            baseTreeSha: treeDiff.baseTreeSha,
            headTreeSha: treeDiff.headTreeSha,
            diffFingerprint: treeDiff.diffFingerprint,
          },
          extraCoverageLimitations: allCoverageLimitations,
        },
      );
      assessmentId = createdRecord.assessmentId;
    }
  }

  if (assessmentId) {
    await env.DB.prepare(
      "UPDATE merge_group_events SET assessment_id=?, updated_at=? WHERE event_id=? AND status != 'CANCELLED'",
    )
      .bind(assessmentId, nowIso(), eventId)
      .run();
  }

  // 5. Verify ChangeRecord & assess aggregate composition
  const combinedVerification = await verifyCombinedChangeRecord(
    env.DB,
    repo.owner_user_id,
    repo.project_id,
    mg.head_sha,
    {
      expectedManifest: persistedManifest,
      ...(assessmentId ? { assessmentId } : {}),
    },
  );

  const assessment = compositionAssessmentSchema.parse(
    assessComposition({
      workspaceId: repo.owner_user_id,
      repositoryId: repo.project_id,
      mergeGroupCommit: mg.head_sha,
      baseCommit: mg.base_sha,
      baseTreeSha: treeDiff.baseTreeSha,
      headTreeSha: treeDiff.headTreeSha,
      aggregateDiffFingerprint: treeDiff.diffFingerprint,
      aggregateChangeSet,
      contractDeltas,
      baseContracts: contractsWithRaw,
      snapshot,
      combinedVerified: combinedVerification.verified && incompleteReasons.length === 0,
      combinedOutcome: combinedVerification.outcome,
      incompleteCoverageReasons: incompleteReasons,
      coverageLimitations: allCoverageLimitations,
      createdAt: nowIso(),
    }),
  );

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
      mg.base_sha,
      assessment.outcome,
      JSON.stringify(assessment),
      nowIso(),
    )
    .run();

  const canCompleteLaterWithEvidence =
    assessment.outcome === "INSUFFICIENT_EVIDENCE" &&
    Boolean(assessmentId) &&
    incompleteReasons.length === 0 &&
    allCoverageLimitations.length === 0 &&
    assessment.coverageLimitations.length === 0;

  let finalStatus: "COMPLETED" | "FAILED" | "BLOCKED" | "ASSESSING";
  let checkStatus: "in_progress" | "completed";
  let checkConclusion: "success" | "failure" | "action_required" | undefined;
  let summaryText: string;

  if (assessment.outcome === "VIOLATION") {
    finalStatus = "FAILED";
    checkStatus = "completed";
    checkConclusion = "failure";
    summaryText = `Detected ${assessment.conflicts.length} composition violation(s): ${assessment.conflicts.map((c) => c.description).join(" | ")}`;
  } else if (assessment.outcome === "SATISFIED" || assessment.outcome === "AUTHORIZED_EXCEPTION") {
    finalStatus = "COMPLETED";
    checkStatus = "completed";
    checkConclusion = "success";
    summaryText = `Aggregate revision ${mg.head_sha} verified via ${combinedVerification.assessmentId} (${treeDiff.changedPaths.length} changed path(s)).`;
  } else if (canCompleteLaterWithEvidence) {
    finalStatus = "ASSESSING";
    checkStatus = "in_progress";
    summaryText = `Aggregate assessment ${assessmentId} awaiting evidence: ${combinedVerification.reason}`;
  } else {
    finalStatus = "BLOCKED";
    checkStatus = "completed";
    checkConclusion = "action_required";
    summaryText =
      [...incompleteReasons, ...assessment.coverageLimitations].join(" ") ||
      combinedVerification.reason;
  }

  // Re-check CANCELLED before publishing Check Run / finalizing DB row
  const latestState = await env.DB.prepare(
    "SELECT status FROM merge_group_events WHERE event_id=?",
  )
    .bind(eventId)
    .first<{ status: string }>();
  if (latestState?.status === "CANCELLED") {
    return {
      eventId,
      status: "CANCELLED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: assessment.compositionId,
      assessmentId,
      checkRunId,
      treeComplete: true,
    };
  }

  checkRunId = await upsertGitHubCheckRun(
    env,
    repo.installation_id,
    repo.full_name,
    checkRunId,
    {
      head_sha: mg.head_sha,
      status: checkStatus,
      ...(checkConclusion ? { conclusion: checkConclusion } : {}),
      external_id: assessment.compositionId,
      output: {
        title:
          checkStatus === "in_progress"
            ? "Traceyard Merge Group: Assessing"
            : `Traceyard Merge Group: ${assessment.outcome}`,
        summary: summaryText,
      },
    },
    fetcher,
  );

  const updateRes = await env.DB.prepare(
    `UPDATE merge_group_events
     SET status=?, outcome=?, composition_id=?, assessment_id=?, check_run_id=?, error_message=?, updated_at=?
     WHERE event_id=? AND status != 'CANCELLED'`,
  )
    .bind(
      finalStatus,
      assessment.outcome,
      assessment.compositionId,
      assessmentId,
      checkRunId,
      finalStatus === "BLOCKED" ? summaryText : null,
      nowIso(),
      eventId,
    )
    .run();

  if ((updateRes.meta?.changes ?? 0) === 0) {
    // Lost race against destroyed -> reconcile Check Run back to cancelled
    if (checkRunId) {
      await upsertGitHubCheckRun(
        env,
        repo.installation_id,
        repo.full_name,
        checkRunId,
        {
          head_sha: mg.head_sha,
          status: "completed",
          conclusion: "cancelled",
          external_id: assessment.compositionId,
          output: {
            title: "Traceyard Merge Group: Cancelled",
            summary: `Merge group for ${mg.head_sha} was destroyed.`,
          },
        },
        fetcher,
      );
    }
    return {
      eventId,
      status: "CANCELLED",
      outcome: "INSUFFICIENT_EVIDENCE",
      compositionId: assessment.compositionId,
      assessmentId,
      checkRunId,
      treeComplete: true,
    };
  }

  return {
    eventId,
    status: finalStatus,
    outcome: assessment.outcome,
    compositionId: assessment.compositionId,
    assessmentId,
    checkRunId,
    treeComplete: true,
  };
}

/**
 * Re-evaluate and finalize an active merge_group_events row when evidence changes
 * for its bound aggregate ChangeRecord assessment. Never revives CANCELLED events.
 */
export async function finalizeMergeGroupAssessment(
  env: Env,
  workspaceId: string,
  assessmentId: string,
  fetcher: typeof fetch = fetch,
): Promise<{
  finalized: boolean;
  status: string | null;
  outcome: string | null;
  checkRunId: number | null;
}> {
  const mgRow = await env.DB.prepare(
    `SELECT m.event_id, m.repository_id, m.head_sha, m.base_sha, m.base_tree_sha, m.head_tree_sha,
            m.diff_fingerprint, m.aggregate_diff_json, m.tree_complete, m.status, m.check_run_id,
            m.composition_id, m.outcome, r.project_id, r.full_name, r.installation_id
     FROM merge_group_events m
     JOIN project_repositories r ON r.repository_id = m.repository_id
     JOIN projects p ON p.id = r.project_id
     WHERE p.owner_user_id=? AND m.assessment_id=?
     ORDER BY m.created_at DESC LIMIT 1`,
  )
    .bind(workspaceId, assessmentId)
    .first<{
      event_id: string;
      repository_id: number;
      head_sha: string;
      base_sha: string | null;
      base_tree_sha: string | null;
      head_tree_sha: string | null;
      diff_fingerprint: string | null;
      aggregate_diff_json: string | null;
      tree_complete: number;
      status: string;
      outcome: string | null;
      check_run_id: number | null;
      composition_id: string | null;
      project_id: string;
      full_name: string;
      installation_id: number | null;
    }>();

  if (!mgRow || mgRow.status !== "ASSESSING") {
    return {
      finalized: false,
      status: mgRow?.status ?? null,
      outcome: mgRow?.outcome ?? null,
      checkRunId: mgRow?.check_run_id ?? null,
    };
  }

  if (mgRow.tree_complete !== 1 || !mgRow.aggregate_diff_json) {
    return {
      finalized: false,
      status: mgRow.status,
      outcome: "INSUFFICIENT_EVIDENCE",
      checkRunId: mgRow.check_run_id,
    };
  }

  const compositionRow = mgRow.composition_id
    ? await env.DB.prepare(
        `SELECT composition_id, merge_group_commit, base_commit, outcome, assessment_json
         FROM composition_assessments
         WHERE workspace_id=? AND composition_id=?`,
      )
        .bind(workspaceId, mgRow.composition_id)
        .first<{
          composition_id: string;
          merge_group_commit: string;
          base_commit: string | null;
          outcome: string;
          assessment_json: string;
        }>()
    : null;

  let persistedComposition: CompositionAssessment;
  try {
    persistedComposition = compositionAssessmentSchema.parse(
      compositionRow ? JSON.parse(compositionRow.assessment_json) : null,
    );
  } catch {
    return {
      finalized: false,
      status: mgRow.status,
      outcome: "INSUFFICIENT_EVIDENCE",
      checkRunId: mgRow.check_run_id,
    };
  }

  const aggregateBinding = persistedComposition.aggregateChangeSet;
  const compositionMatchesEvent =
    persistedComposition.compositionId === mgRow.composition_id &&
    persistedComposition.mergeGroupCommit === mgRow.head_sha &&
    (persistedComposition.baseCommit ?? null) === (mgRow.base_sha ?? null) &&
    (persistedComposition.baseTreeSha ?? null) === (mgRow.base_tree_sha ?? null) &&
    (persistedComposition.headTreeSha ?? null) === (mgRow.head_tree_sha ?? null) &&
    (persistedComposition.aggregateDiffFingerprint ?? null) === (mgRow.diff_fingerprint ?? null) &&
    (!aggregateBinding ||
      (aggregateBinding.baseCommit === (mgRow.base_sha ?? null) &&
        aggregateBinding.headCommit === mgRow.head_sha &&
        (aggregateBinding.baseTreeSha ?? null) === (mgRow.base_tree_sha ?? null) &&
        (aggregateBinding.headTreeSha ?? null) === (mgRow.head_tree_sha ?? null) &&
        (aggregateBinding.aggregateDiffFingerprint ?? null) === (mgRow.diff_fingerprint ?? null)));

  if (!compositionMatchesEvent) {
    return {
      finalized: false,
      status: mgRow.status,
      outcome: "INSUFFICIENT_EVIDENCE",
      checkRunId: mgRow.check_run_id,
    };
  }

  const hasBreakingConflict = persistedComposition.conflicts.some(
    (conflict) => conflict.severity === "breaking",
  );
  if (persistedComposition.outcome === "VIOLATION" || hasBreakingConflict) {
    // A persisted aggregate violation may be finalized as failure, but never as success.
    // Coverage-limited compositions remain assessing and require an explicit reassessment path.
  } else if (
    persistedComposition.coverageLimitations.length > 0
  ) {
    return {
      finalized: false,
      status: mgRow.status,
      outcome: "INSUFFICIENT_EVIDENCE",
      checkRunId: mgRow.check_run_id,
    };
  }

  const verification = await verifyCombinedChangeRecord(
    env.DB,
    workspaceId,
    mgRow.project_id,
    mgRow.head_sha,
    { assessmentId },
  );

  // Check if ChangeRecord has any VIOLATED obligation
  const crRow = await env.DB.prepare(
    "SELECT outcome FROM change_records WHERE workspace_id=? AND assessment_id=?",
  )
    .bind(workspaceId, assessmentId)
    .first<{ outcome: string }>();

  let nextOutcome: "SATISFIED" | "VIOLATION" | "INSUFFICIENT_EVIDENCE" | "AUTHORIZED_EXCEPTION" =
    "INSUFFICIENT_EVIDENCE";
  let nextStatus = "ASSESSING";
  let checkStatus: "in_progress" | "completed" = "in_progress";
  let checkConclusion: "success" | "failure" | "action_required" | undefined;
  let summary = verification.reason;

  if (persistedComposition.outcome === "VIOLATION" || hasBreakingConflict || verification.outcome === "VIOLATION") {
    nextOutcome = "VIOLATION";
    nextStatus = "FAILED";
    checkStatus = "completed";
    checkConclusion = "failure";
    summary = `Aggregate assessment ${assessmentId} recorded an engineering violation.`;
  } else if (verification.verified && verification.outcome === "AUTHORIZED_EXCEPTION") {
    nextOutcome = "AUTHORIZED_EXCEPTION";
    nextStatus = "COMPLETED";
    checkStatus = "completed";
    checkConclusion = "success";
    summary = `Aggregate revision ${mgRow.head_sha} authorized by exception via ${assessmentId}.`;
  } else if (verification.verified) {
    nextOutcome = "SATISFIED";
    nextStatus = "COMPLETED";
    checkStatus = "completed";
    checkConclusion = "success";
    summary = `Aggregate revision ${mgRow.head_sha} verified via ${assessmentId}.`;
  } else if (crRow?.outcome === "VIOLATION") {
    nextOutcome = "VIOLATION";
    nextStatus = "FAILED";
    checkStatus = "completed";
    checkConclusion = "failure";
    summary = `Aggregate assessment ${assessmentId} recorded an engineering violation.`;
  }

  let checkRunId = mgRow.check_run_id;
  if (mgRow.installation_id) {
    // Re-check active eligibility before calling GitHub. Ordinary evidence may only
    // finalize an event that is still assessing.
    const fresh = await env.DB.prepare("SELECT status FROM merge_group_events WHERE event_id=?")
      .bind(mgRow.event_id)
      .first<{ status: string }>();
    if (fresh?.status !== "ASSESSING") {
      return {
        finalized: false,
        status: fresh?.status ?? mgRow.status,
        outcome: mgRow.outcome ?? null,
        checkRunId,
      };
    }
    checkRunId = await upsertGitHubCheckRun(
      env,
      mgRow.installation_id,
      mgRow.full_name,
      checkRunId,
      {
        head_sha: mgRow.head_sha,
        status: checkStatus,
        ...(checkConclusion ? { conclusion: checkConclusion } : {}),
        external_id: mgRow.composition_id ?? assessmentId,
        output: {
          title:
            checkStatus === "in_progress"
              ? "Traceyard Merge Group: Assessing"
              : `Traceyard Merge Group: ${nextOutcome}`,
          summary,
        },
      },
      fetcher,
    );
  }

  const updateRes = await env.DB.prepare(
    `UPDATE merge_group_events
     SET status=?, outcome=?, check_run_id=?, updated_at=?
     WHERE event_id=? AND status='ASSESSING'`,
  )
    .bind(nextStatus, nextOutcome, checkRunId, nowIso(), mgRow.event_id)
    .run();

  if ((updateRes.meta?.changes ?? 0) === 0) {
    // Re-read the winner before publishing anything to GitHub; it may have completed successfully, failed, or been cancelled.
    const authoritative = await env.DB.prepare(
      "SELECT status, outcome, check_run_id FROM merge_group_events WHERE event_id=?",
    ).bind(mgRow.event_id).first<PersistedMergeGroupState>();
    const persisted = authoritative ?? { status: mgRow.status, outcome: mgRow.outcome, check_run_id: mgRow.check_run_id };
    const authoritativeCheckRunId = persisted.check_run_id ?? checkRunId;
    if (mgRow.installation_id && authoritativeCheckRunId) {
      await upsertGitHubCheckRun(
        env,
        mgRow.installation_id,
        mgRow.full_name,
        authoritativeCheckRunId,
        checkRunBodyForPersistedMergeGroup(persisted, mgRow.head_sha, mgRow.composition_id ?? assessmentId),
        fetcher,
      );
    }
    return { finalized: false, status: persisted.status, outcome: persisted.outcome, checkRunId: authoritativeCheckRunId };
  }

  if (mgRow.composition_id && nextOutcome !== "INSUFFICIENT_EVIDENCE") {
    await env.DB.prepare(
      `UPDATE composition_assessments
       SET outcome=?, assessment_json=?
       WHERE workspace_id=? AND composition_id=?`,
    )
      .bind(
        nextOutcome,
        JSON.stringify({ ...persistedComposition, outcome: nextOutcome }),
        workspaceId,
        mgRow.composition_id,
      )
      .run();
  }

  return {
    finalized: nextStatus === "COMPLETED" || nextStatus === "FAILED",
    status: nextStatus,
    outcome: nextOutcome,
    checkRunId,
  };
}
