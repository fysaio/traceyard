import { createHash } from "node:crypto";
import { canonicalJson, compareOpenApiSpecs } from "./contract-compatibility.mjs";
import { analyzeCrossSystemImpact } from "./impact-engine.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function formatChangeIds(ids) {
  const sorted = [...ids].sort(compare);
  if (sorted.length <= 5) return sorted.join(", ");
  return `${sorted.slice(0, 5).join(", ")} (+${sorted.length - 5} more)`;
}

function conflictIdFor(kind, involvedChangeIds, key) {
  return `conf_${sha256(canonicalJson({ kind, involvedChangeIds: [...involvedChangeIds].sort(compare), key })).slice(0, 24)}`;
}

/**
 * Assess a combined set of candidate changes (e.g., a GitHub merge_group) for
 * composition incompatibilities. Never reuses individual PR evidence as proof of
 * combined correctness.
 */
export function assessComposition({
  workspaceId,
  repositoryId,
  mergeGroupCommit,
  baseCommit = null,
  candidates,
  baseContracts = [],
  snapshot = null,
  combinedVerified = false,
  incompleteCoverageReasons = [],
  createdAt = new Date().toISOString(),
}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new TypeError("At least one candidate change is required for composition assessment.");
  }

  const conflicts = [];
  const contractById = new Map(baseContracts.map((c) => [c.contractId, c]));

  // 1. Overlapping file / migration modifications
  const candidatesByPath = new Map();
  const migrationCandidates = [];
  for (const cand of candidates) {
    let touchesMigration = false;
    for (const path of cand.changedPaths) {
      if (!candidatesByPath.has(path)) candidatesByPath.set(path, []);
      candidatesByPath.get(path).push(cand.changeId);
      if (/(?:^|\/)migrations?\/|\.migration\.sql$|schema\.(?:sql|prisma)$/i.test(path)) {
        touchesMigration = true;
      }
    }
    if (touchesMigration) migrationCandidates.push(cand);
  }

  for (const [path, ids] of candidatesByPath.entries()) {
    if (ids.length > 1) {
      conflicts.push({
        conflictId: conflictIdFor("overlapping_migration_or_shared_surface", ids, path),
        kind: "overlapping_migration_or_shared_surface",
        severity: "breaking",
        description: `Multiple candidate changes (${formatChangeIds(ids)}) modify "${path}".`.slice(0, 500),
        involvedChangeIds: [...ids].sort(compare),
        contractId: null,
        affectedPaths: [path],
      });
    }
  }

  if (migrationCandidates.length > 1) {
    const ids = migrationCandidates.map((c) => c.changeId).sort(compare);
    const paths = [...new Set(migrationCandidates.flatMap((c) => c.changedPaths))].sort(compare);
    conflicts.push({
      conflictId: conflictIdFor("overlapping_migration_or_shared_surface", ids, "migrations"),
      kind: "overlapping_migration_or_shared_surface",
      severity: "breaking",
      description: `Multiple candidate changes (${formatChangeIds(ids)}) modify database migrations concurrently; ordering must be verified on the combined revision.`.slice(0, 500),
      involvedChangeIds: ids,
      contractId: null,
      affectedPaths: paths,
    });
  }

  // 2. Overlapping contract modifications
  const deltasByContract = new Map();
  for (const cand of candidates) {
    for (const delta of cand.contractDeltas ?? []) {
      if (!deltasByContract.has(delta.contractId)) deltasByContract.set(delta.contractId, []);
      deltasByContract.get(delta.contractId).push({ changeId: cand.changeId, delta });
    }
  }

  for (const [contractId, entries] of deltasByContract.entries()) {
    if (entries.length > 1) {
      const ids = entries.map((e) => e.changeId).sort(compare);
      const specs = entries.map((e) => canonicalJson(e.delta.candidateSpec));
      const allIdentical = specs.every((s) => s === specs[0]);
      if (!allIdentical) {
        conflicts.push({
          conflictId: conflictIdFor("overlapping_contract_modification", ids, contractId),
          kind: "overlapping_contract_modification",
          severity: "breaking",
          description: `Candidate changes (${ids.join(", ")}) make conflicting modifications to contract ${contractId}.`,
          involvedChangeIds: ids,
          contractId,
          affectedPaths: [],
        });
      }
    }
  }

  // 3. Provider-consumer incompatibility across candidates using system snapshot + contract compatibility
  if (snapshot && candidates.length > 1) {
    const impactsByChangeId = new Map();
    for (const cand of candidates) {
      const impact = analyzeCrossSystemImpact({
        snapshot,
        changeSet: {
          changeId: cand.changeId,
          repositoryId,
          headCommit: cand.headCommit,
          changedPaths: cand.changedPaths,
          isProvisionalLocal: false,
          source: "merge_group",
        },
        contracts: baseContracts,
      });
      impactsByChangeId.set(cand.changeId, impact);
    }

    for (const providerCand of candidates) {
      const providerImpact = impactsByChangeId.get(providerCand.changeId);
      if (!providerImpact || providerImpact.affectedContractIds.length === 0) continue;

      for (const consumerCand of candidates) {
        if (consumerCand.changeId === providerCand.changeId) continue;
        const consumerImpact = impactsByChangeId.get(consumerCand.changeId);
        if (!consumerImpact) continue;

        const sharedAffectedEntities = providerImpact.findings
          .filter((f) => consumerImpact.changedEntityIds.includes(f.affectedEntityId))
          .map((f) => f.affectedEntityId);

        if (sharedAffectedEntities.length > 0) {
          // Check if provider's contract delta is incompatible or unverified with consumer's changes
          for (const contractId of providerImpact.affectedContractIds) {
            const delta = (providerCand.contractDeltas ?? []).find((d) => d.contractId === contractId);
            const baseContract = contractById.get(contractId);
            let isBreaking = true;
            if (delta && baseContract?.rawSpec) {
              const compat = compareOpenApiSpecs(
                baseContract.rawSpec,
                delta.candidateSpec,
                baseContract.policy ?? {},
              );
              isBreaking = compat.outcome !== "compatible";
            }
            const ids = [providerCand.changeId, consumerCand.changeId].sort(compare);
            conflicts.push({
              conflictId: conflictIdFor("provider_consumer_incompatibility", ids, contractId),
              kind: "provider_consumer_incompatibility",
              severity: isBreaking ? "breaking" : "warning",
              description: `Change ${providerCand.changeId} modifies contract ${contractId} while ${consumerCand.changeId} modifies an impacted consumer in the same composition.`,
              involvedChangeIds: ids,
              contractId,
              affectedPaths: [
                ...new Set([...providerCand.changedPaths, ...consumerCand.changedPaths]),
              ].sort(compare),
            });
          }
        }
      }
    }
  }

  const hasBreaking = conflicts.some((c) => c.severity === "breaking");
  const hasIncompleteCoverage =
    Array.isArray(incompleteCoverageReasons) && incompleteCoverageReasons.length > 0;
  const outcome = hasBreaking
    ? "VIOLATION"
    : !hasIncompleteCoverage && combinedVerified && conflicts.length === 0
      ? "SATISFIED"
      : "INSUFFICIENT_EVIDENCE";

  const compositionId = `comp_${sha256(
    canonicalJson({
      workspaceId,
      repositoryId,
      mergeGroupCommit,
      candidateIds: candidates.map((c) => `${c.changeId}:${c.headCommit}`).sort(compare),
    }),
  ).slice(0, 24)}`;

  return {
    compositionId,
    workspaceId,
    repositoryId,
    mergeGroupCommit,
    baseCommit,
    candidates,
    conflicts,
    individualEvidenceReused: false,
    outcome,
    createdAt,
  };
}
