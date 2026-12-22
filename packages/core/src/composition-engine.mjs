import { createHash } from "node:crypto";
import { canonicalJson, compareOpenApiSpecs } from "./contract-compatibility.mjs";
import { analyzeCrossSystemImpact } from "./impact-engine.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function conflictIdFor(kind, involvedChangeIds, key) {
  return `conf_${sha256(canonicalJson({ kind, involvedChangeIds: [...involvedChangeIds].sort(compare), key })).slice(0, 24)}`;
}

const MIGRATION_PATH_RE = /(?:^|\/)migrations?\/|\.migration\.sql$|schema\.(?:sql|prisma)$/i;

/**
 * Assess an aggregate ChangeSet (e.g., from a GitHub merge_group) for contract
 * compatibility, cross-system consumer impact, and coverage completeness.
 * Never reuses individual PR evidence as proof of combined correctness.
 */
export function assessComposition({
  workspaceId,
  repositoryId,
  mergeGroupCommit,
  baseCommit = null,
  baseTreeSha = null,
  headTreeSha = null,
  aggregateDiffFingerprint = null,
  aggregateChangeSet = null,
  contractDeltas = [],
  candidates = [],
  baseContracts = [],
  snapshot = null,
  combinedVerified = false,
  combinedOutcome = null,
  incompleteCoverageReasons = [],
  coverageLimitations = [],
  createdAt = new Date().toISOString(),
}) {
  const hasCandidates = Array.isArray(candidates) && candidates.length > 0;
  const allIncompleteReasons = [...(incompleteCoverageReasons ?? [])];
  const allCoverageLimitations = [...(coverageLimitations ?? [])];

  if (
    !aggregateChangeSet &&
    !hasCandidates &&
    allIncompleteReasons.length === 0 &&
    allCoverageLimitations.length === 0
  ) {
    throw new TypeError(
      "An aggregateChangeSet or at least one candidate change is required for composition assessment.",
    );
  }

  const synthesizedPaths = [
    ...new Set((candidates ?? []).flatMap((c) => c.changedPaths ?? [])),
  ].sort(compare);

  const effectiveChangeSet = aggregateChangeSet ?? {
    changeId: `chg_mg_${mergeGroupCommit.slice(0, 12)}`,
    repositoryId,
    baseCommit,
    headCommit: mergeGroupCommit,
    baseTreeSha,
    headTreeSha,
    mergeGroupCommit,
    aggregateDiffFingerprint,
    isProvisionalLocal: false,
    changedPaths: synthesizedPaths,
    source: "merge_group",
  };

  const conflicts = [];
  const contractById = new Map(baseContracts.map((c) => [c.contractId, c]));
  const involvedIds = [effectiveChangeSet.changeId];

  // 1. Legacy candidate-mode conflicting contract delta check (when no aggregate contractDeltas provided)
  const effectiveDeltas = [...(contractDeltas ?? [])];
  if (effectiveDeltas.length === 0 && hasCandidates) {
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
        if (!specs.every((s) => s === specs[0])) {
          conflicts.push({
            conflictId: conflictIdFor("overlapping_contract_modification", ids, contractId),
            kind: "overlapping_contract_modification",
            severity: "breaking",
            description: `Candidate changes (${ids.join(", ")}) make conflicting modifications to contract ${contractId}.`,
            involvedChangeIds: ids,
            contractId,
            affectedPaths: [],
          });
        } else {
          effectiveDeltas.push({
            contractId,
            contractName: entries[0].delta.contractName,
            changeKind: "modified",
            headSpec: entries[0].delta.candidateSpec,
          });
        }
      } else if (entries.length === 1) {
        effectiveDeltas.push({
          contractId,
          contractName: entries[0].delta.contractName,
          changeKind: "modified",
          headSpec: entries[0].delta.candidateSpec,
        });
      }
    }
  }

  if (effectiveChangeSet.changedPaths.length === 0) {
    allCoverageLimitations.push(
      "Aggregate diff contains zero changed paths; empty merge-group diffs fail closed without an explicit no-op policy.",
    );
  }

  // 2. Unsupported migration / schema surfaces must remain fail-closed until migration adapters exist
  const migrationPaths = (effectiveChangeSet.changedPaths ?? []).filter((p) =>
    MIGRATION_PATH_RE.test(p),
  );
  if (migrationPaths.length > 0) {
    allCoverageLimitations.push(
      `Unsupported migration/schema surface(s) modified (${migrationPaths.slice(0, 5).join(", ")}); migration validation adapter is required.`,
    );
  }

  // 3. Single-pass aggregate cross-system impact analysis against SystemSnapshot
  let impactResult = null;
  if (snapshot && effectiveChangeSet.changedPaths.length > 0) {
    impactResult = analyzeCrossSystemImpact({
      snapshot,
      changeSet: effectiveChangeSet,
      contracts: baseContracts,
    });
  }

  // 4. Evaluate contract deltas derived from base/head aggregate revisions
  const breakingContractIds = new Set();
  for (const delta of effectiveDeltas) {
    const baseContract = contractById.get(delta.contractId);
    const affectedPaths = [
      ...(delta.sourcePath ? [delta.sourcePath] : []),
      ...(baseContract?.sourcePath && baseContract.sourcePath !== delta.sourcePath
        ? [baseContract.sourcePath]
        : []),
    ].sort(compare);

    if (delta.changeKind === "deleted") {
      breakingContractIds.add(delta.contractId);
      conflicts.push({
        conflictId: conflictIdFor("deleted_registered_contract", involvedIds, delta.contractId),
        kind: "deleted_registered_contract",
        severity: "breaking",
        description: `Registered contract "${delta.contractName ?? delta.contractId}" at "${delta.sourcePath ?? baseContract?.sourcePath ?? "unknown"}" was deleted in the aggregate change.`,
        involvedChangeIds: involvedIds,
        contractId: delta.contractId,
        affectedPaths,
      });
      continue;
    }

    if (delta.unsupportedReason) {
      allCoverageLimitations.push(delta.unsupportedReason);
      continue;
    }

    const contractType = delta.contractType ?? baseContract?.contractType ?? "openapi";
    if (contractType !== "openapi") {
      allCoverageLimitations.push(
        `Contract "${delta.contractName ?? delta.contractId}" uses unsupported type "${contractType}".`,
      );
      continue;
    }

    const baseSpec = delta.baseSpec ?? baseContract?.rawSpec;
    const headSpec = delta.headSpec ?? delta.candidateSpec;
    if (delta.changeKind === "modified" || (baseSpec && headSpec)) {
      if (!baseSpec || !headSpec) {
        allCoverageLimitations.push(
          `Contract "${delta.contractName ?? delta.contractId}" is missing base or head specification for comparison.`,
        );
        continue;
      }
      const compat = compareOpenApiSpecs(
        baseSpec,
        headSpec,
        baseContract?.policy ?? {},
      );
      if (compat.outcome === "incompatible") {
        breakingContractIds.add(delta.contractId);
        const contractSourcePath = delta.sourcePath ?? baseContract?.sourcePath ?? null;
        const contractEntityIds = new Set(
          (snapshot?.entities ?? [])
            .filter((e) => contractSourcePath && e.path === contractSourcePath)
            .map((e) => e.id),
        );
        const hasConsumerImpact = Boolean(
          (impactResult?.findings?.some(
            (f) => f.relationshipPath.length > 0 && impactResult.affectedContractIds.includes(delta.contractId),
          )) ||
            (snapshot?.relationships ?? []).some(
              (r) =>
                ["CONSUMES", "DEPENDS_ON", "IMPORTS"].includes(r.type) &&
                contractEntityIds.has(r.targetEntityId),
            ),
        );
        conflicts.push({
          conflictId: conflictIdFor(
            hasConsumerImpact ? "provider_consumer_incompatibility" : "contract_incompatibility",
            involvedIds,
            delta.contractId,
          ),
          kind: hasConsumerImpact ? "provider_consumer_incompatibility" : "contract_incompatibility",
          severity: "breaking",
          description: `Aggregate change introduces breaking incompatibility in contract "${delta.contractName ?? delta.contractId}": ${(compat.breakingChanges ?? []).map((b) => b.message).join("; ") || "incompatible specification change."}`.slice(0, 500),
          involvedChangeIds: involvedIds,
          contractId: delta.contractId,
          affectedPaths,
        });
      } else if (compat.outcome !== "compatible") {
        // Handles "invalid_specification", "unsupported_feature", and any unrecognized outcome fail-closed
        allCoverageLimitations.push(
          `Contract "${delta.contractName ?? delta.contractId}" compatibility check returned ${compat.outcome}: ${[...(compat.unsupportedFeatures ?? []), ...(compat.invalidReasons ?? [])].join("; ") || "unrecognized or incomplete compatibility outcome."}`.slice(0, 500),
        );
      }
    }
  }

  const hasBreaking = conflicts.some((c) => c.severity === "breaking");
  const hasIncompleteCoverage =
    allIncompleteReasons.length > 0 || allCoverageLimitations.length > 0;
  const outcome = hasBreaking
    ? "VIOLATION"
    : !hasIncompleteCoverage && combinedVerified && conflicts.length === 0
      ? combinedOutcome === "AUTHORIZED_EXCEPTION"
        ? "AUTHORIZED_EXCEPTION"
        : "SATISFIED"
      : "INSUFFICIENT_EVIDENCE";

  const compositionId = `comp_${sha256(
    canonicalJson({
      workspaceId,
      repositoryId,
      mergeGroupCommit,
      aggregateDiffFingerprint: aggregateDiffFingerprint ?? effectiveChangeSet.changeId,
    }),
  ).slice(0, 24)}`;

  return {
    compositionId,
    workspaceId,
    repositoryId,
    mergeGroupCommit,
    baseCommit,
    baseTreeSha,
    headTreeSha,
    aggregateDiffFingerprint,
    ...(effectiveChangeSet.changedPaths.length > 0
      ? { aggregateChangeSet: effectiveChangeSet }
      : {}),
    candidates: candidates ?? [],
    conflicts,
    coverageLimitations: [...new Set(allCoverageLimitations)].sort(compare),
    individualEvidenceReused: false,
    outcome,
    createdAt,
  };
}
