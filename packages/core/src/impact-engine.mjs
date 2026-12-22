import { createHash } from "node:crypto";
import { planChangedChecks } from "./change-planner.mjs";

export const IMPACT_ENGINE_VERSION = "impact/1.0.0";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

function combineCertainty(current, edgeState) {
  if (current === "Unknown" || edgeState === "Unknown" || edgeState === "Unsupported" || edgeState === "Stale") {
    return "Unknown";
  }
  if (current === "Candidate" || edgeState === "Candidate") {
    return "Candidate";
  }
  return "Confirmed";
}

/**
 * Deterministic cross-system impact closure over a SystemSnapshot, registered contracts,
 * and an explicit ChangeSet. Optionally delegates check selection to planChangedChecks.
 */
export function analyzeCrossSystemImpact({
  snapshot,
  changeSet,
  contracts = [],
  repositoryIndex = null,
  capabilityProfile = null,
  plannerPolicy = undefined,
  maxDepth = 5,
}) {
  if (!snapshot || !Array.isArray(snapshot.entities) || !Array.isArray(snapshot.relationships)) {
    throw new TypeError("A valid SystemSnapshot is required.");
  }
  if (!changeSet || !Array.isArray(changeSet.changedPaths) || changeSet.changedPaths.length === 0) {
    throw new TypeError("A ChangeSet with at least one changedPath is required.");
  }

  const entityById = new Map(snapshot.entities.map((e) => [e.id, e]));
  const changedPaths = [...new Set(changeSet.changedPaths)].sort(compare);
  const changedEntities = [];
  const unexaminedSurfaces = new Set(snapshot.coverage?.unsupportedSurfaces ?? []);
  const missingMappings = new Set();

  for (const path of changedPaths) {
    const matches = snapshot.entities.filter(
      (e) =>
        e.path === path &&
        (!e.repositoryId || e.repositoryId === changeSet.repositoryId),
    );
    if (matches.length === 0) {
      unexaminedSurfaces.add(path);
      missingMappings.add(`No indexed entity for changed path: ${path}`);
    } else {
      for (const m of matches) changedEntities.push(m);
    }
  }

  // Index relationships for traversal:
  // Impact propagates:
  // - Inbound: something IMPORTS / DEPENDS_ON / CONSUMES / TESTS / READS / GENERATED_FROM / VALIDATED_BY the changed entity
  // - Outbound: changed contract CONTRACT_GOVERNS surface, or source GENERATES artifact, or repo EXPOSES surface
  const inboundByTarget = new Map();
  const outboundBySource = new Map();
  for (const rel of snapshot.relationships) {
    if (!inboundByTarget.has(rel.targetEntityId)) inboundByTarget.set(rel.targetEntityId, []);
    inboundByTarget.get(rel.targetEntityId).push(rel);
    if (!outboundBySource.has(rel.sourceEntityId)) outboundBySource.set(rel.sourceEntityId, []);
    outboundBySource.get(rel.sourceEntityId).push(rel);
  }

  const INBOUND_PROPAGATION = new Set([
    "IMPORTS",
    "DEPENDS_ON",
    "CONSUMES",
    "TESTS",
    "READS",
    "GENERATED_FROM",
    "VALIDATED_BY",
    "CONTRACT_GOVERNS",
    "IMPLEMENTS",
  ]);
  const OUTBOUND_PROPAGATION = new Set([
    "CONTRACT_GOVERNS",
    "GENERATES",
    "EXPOSES",
    "PRODUCES",
    "WRITES",
  ]);

  // Also check if a changed entity is a file inside a package/contract: if a contract shares the path, include it.
  const visited = new Map(); // entityId -> { certainty, path, entity }
  const queue = [];
  for (const ent of changedEntities) {
    visited.set(ent.id, { certainty: "Confirmed", path: [], entity: ent });
    queue.push({ id: ent.id, depth: 0, certainty: "Confirmed", path: [] });
  }

  // If a source file changed inside a package that exposes/owns a contract or is tested by tests,
  // allow bounded BFS across inbound/outbound edges.
  while (queue.length > 0) {
    const current = queue.shift();
    if (current.depth >= maxDepth) continue;

    const candidates = [];
    for (const rel of inboundByTarget.get(current.id) ?? []) {
      if (INBOUND_PROPAGATION.has(rel.type)) {
        candidates.push({ rel, nextId: rel.sourceEntityId });
      }
    }
    for (const rel of outboundBySource.get(current.id) ?? []) {
      if (OUTBOUND_PROPAGATION.has(rel.type)) {
        candidates.push({ rel, nextId: rel.targetEntityId });
      }
    }

    candidates.sort((a, b) => compare(a.rel.id, b.rel.id));
    for (const { rel, nextId } of candidates) {
      const nextEntity = entityById.get(nextId);
      if (!nextEntity) continue;
      const nextCertainty = combineCertainty(current.certainty, rel.state);
      const step = {
        relationshipId: rel.id,
        type: rel.type,
        fromEntityId: rel.sourceEntityId,
        toEntityId: rel.targetEntityId,
        state: rel.state,
        provenanceCategory: rel.provenance.category,
      };
      const nextPath = [...current.path, step];
      const existing = visited.get(nextId);
      if (!existing || (existing.path.length > nextPath.length)) {
        visited.set(nextId, { certainty: nextCertainty, path: nextPath, entity: nextEntity });
        queue.push({ id: nextId, depth: current.depth + 1, certainty: nextCertainty, path: nextPath });
      }
    }
  }

  const contractsByPath = new Map();
  for (const c of contracts) {
    if (c.sourcePath) {
      contractsByPath.set(`${c.repositoryId ?? ""}:${c.sourcePath}`, c);
      contractsByPath.set(`:${c.sourcePath}`, c);
    }
  }

  const affectedContractIds = new Set();
  const findings = [];
  for (const [entityId, info] of visited.entries()) {
    const ent = info.entity;
    const matchedContract =
      ent.path
        ? contractsByPath.get(`${ent.repositoryId ?? ""}:${ent.path}`) ??
          contractsByPath.get(`:${ent.path}`) ??
          null
        : null;
    if (matchedContract) {
      affectedContractIds.add(matchedContract.contractId);
    }

    const crossRepository =
      Boolean(ent.repositoryId && ent.repositoryId !== changeSet.repositoryId) ||
      info.path.some((s) => {
        const rel = snapshot.relationships.find((r) => r.id === s.relationshipId);
        return Boolean(rel?.crossRepository);
      });

    const reason =
      info.path.length === 0
        ? `Directly modified by change in ${ent.path ?? ent.name}.`
        : `Impacted via ${info.path.map((s) => s.type).join(" -> ")} from ${changedPaths[0]}.`;

    const evidenceRefs = [
      ...new Set(
        info.path.map((s) => {
          const rel = snapshot.relationships.find((r) => r.id === s.relationshipId);
          return rel?.provenance.source ?? s.relationshipId;
        }),
      ),
    ];
    if (evidenceRefs.length === 0 && ent.path) evidenceRefs.push(ent.path);

    const findingId = `imp_${sha256(
      canonicalJson({
        snapshotId: snapshot.snapshotId,
        changeId: changeSet.changeId,
        entityId,
      }),
    ).slice(0, 24)}`;

    findings.push({
      findingId,
      affectedEntityId: entityId,
      affectedEntityType: ent.type,
      affectedEntityName: ent.name,
      affectedRepositoryId: ent.repositoryId ?? null,
      relationshipPath: info.path,
      certainty: info.certainty,
      reason,
      evidenceRefs,
      snapshotId: snapshot.snapshotId,
      contractId: matchedContract?.contractId ?? null,
      crossRepository,
      coverageLimitation:
        info.certainty === "Unknown"
          ? "Path includes an unconfirmed, stale, or unsupported relationship."
          : null,
    });
  }

  findings.sort((a, b) => compare(a.findingId, b.findingId));

  const unresolvedDependencies = [];
  if ((snapshot.coverage?.unknownEdges ?? 0) > 0) {
    unresolvedDependencies.push(
      `${snapshot.coverage.unknownEdges} unresolved import edge(s) in system snapshot.`,
    );
  }
  const inaccessibleConsumers = [...(snapshot.coverage?.inaccessibleConsumers ?? [])].sort(compare);
  const indexTruncated = Boolean(snapshot.coverage?.truncated);
  const warnings = [...(snapshot.coverage?.warnings ?? [])];

  let plannedChecks;
  if (repositoryIndex && capabilityProfile) {
    plannedChecks = planChangedChecks(repositoryIndex, capabilityProfile, changedPaths, {
      policy: plannerPolicy,
      metadata: { changeId: changeSet.changeId, source: changeSet.source },
    });
  }

  const complete =
    unexaminedSurfaces.size === 0 &&
    unresolvedDependencies.length === 0 &&
    inaccessibleConsumers.length === 0 &&
    missingMappings.size === 0 &&
    !indexTruncated;

  return {
    engineVersion: IMPACT_ENGINE_VERSION,
    snapshotId: snapshot.snapshotId,
    changeSet,
    changedEntityIds: changedEntities.map((e) => e.id).sort(compare),
    affectedContractIds: [...affectedContractIds].sort(compare),
    findings,
    coverage: {
      complete,
      unexaminedSurfaces: [...unexaminedSurfaces].sort(compare),
      unresolvedDependencies,
      inaccessibleConsumers,
      unsupportedSourceTypes: [],
      missingMappings: [...missingMappings].sort(compare),
      indexTruncated,
      warnings: warnings.slice(0, 50),
    },
    ...(plannedChecks ? { plannedChecks } : {}),
  };
}
