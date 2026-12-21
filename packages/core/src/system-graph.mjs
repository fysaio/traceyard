import { createHash } from "node:crypto";

export const SYSTEM_GRAPH_EXTRACTOR_VERSION = "system-graph/1.0.0";

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function entityIdFor(scope, type, stableKey) {
  return `ent_${sha256(canonicalJson({ scope, type, stableKey })).slice(0, 24)}`;
}

export function relationshipIdFor(type, sourceEntityId, targetEntityId, category, source) {
  return `rel_${sha256(
    canonicalJson({ type, sourceEntityId, targetEntityId, category, source }),
  ).slice(0, 24)}`;
}

export function snapshotIdFor(payload) {
  return `snap_${sha256(canonicalJson(payload)).slice(0, 24)}`;
}

function normalizePath(path) {
  if (!path || typeof path !== "string") return null;
  const cleaned = path.trim().replace(/^\.\//, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.split("/").includes("..")) return null;
  return cleaned;
}

function detectContractKind(path) {
  const lower = path.toLowerCase();
  if (/(?:^|\/)(?:openapi|swagger)(?:[._-].*)?\.(?:ya?ml|json)$/.test(lower)) return "openapi";
  if (/(?:^|\/)asyncapi(?:[._-].*)?\.(?:ya?ml|json)$/.test(lower)) return "asyncapi";
  if (/\.proto$/.test(lower)) return "protobuf";
  if (/\.(?:graphql|gql)$/.test(lower)) return "graphql";
  if (/(?:^|\/)migrations?\/.*\.sql$/.test(lower) || /\.migration\.sql$/.test(lower))
    return "db_migration";
  if (/(?:^|\/)schema\.sql$/.test(lower) || /(?:^|\/)schema\.prisma$/.test(lower))
    return "db_schema";
  return null;
}

function parseCodeowners(content) {
  const rules = [];
  for (const rawLine of String(content ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const [pattern, ...owners] = parts;
    rules.push({ pattern, owners });
  }
  return rules;
}

function parsePackageDependencies(content) {
  try {
    const pkg = JSON.parse(content);
    const deps = new Map();
    for (const [section, kind] of [
      ["dependencies", "runtime"],
      ["peerDependencies", "peer"],
      ["devDependencies", "dev"],
    ]) {
      const entries = pkg?.[section];
      if (!entries || typeof entries !== "object") continue;
      for (const [name, version] of Object.entries(entries)) {
        if (typeof version === "string") deps.set(name, { version, kind });
      }
    }
    return { name: typeof pkg?.name === "string" ? pkg.name : null, deps };
  } catch {
    return { name: null, deps: new Map() };
  }
}

function addEntity(entityMap, entity) {
  const existing = entityMap.get(entity.id);
  if (!existing) {
    entityMap.set(entity.id, entity);
    return entity;
  }
  // Deterministically merge metadata if the same stable entity is observed twice.
  if (existing.fingerprint !== entity.fingerprint) {
    entityMap.set(entity.id, {
      ...existing,
      ...entity,
      metadata: { ...existing.metadata, ...entity.metadata },
    });
  }
  return entityMap.get(entity.id);
}

const STATE_PRIORITY = {
  Confirmed: 5,
  Candidate: 4,
  Stale: 3,
  Unsupported: 2,
  Unknown: 1,
};

function addRelationship(relMap, entityMap, rel) {
  if (!entityMap.has(rel.sourceEntityId)) {
    throw new Error(`Invalid relationship sourceEntityId: ${rel.sourceEntityId}`);
  }
  if (!entityMap.has(rel.targetEntityId)) {
    throw new Error(`Invalid relationship targetEntityId: ${rel.targetEntityId}`);
  }
  const existing = relMap.get(rel.id);
  if (!existing || STATE_PRIORITY[rel.state] > STATE_PRIORITY[existing.state]) {
    relMap.set(rel.id, rel);
  }
}

/**
 * Build a deterministic, typed SystemSnapshot from an existing repository index
 * (and optional capability profile / raw file metadata).
 */
export function buildSystemSnapshot(input) {
  const workspaceId = input.workspaceId ?? "ws_local";
  const repo = input.repository ?? {};
  const repositoryId = repo.repositoryId ?? "repo_local";
  const githubRepoId = repo.githubRepoId ?? null;
  const fullName = repo.fullName ?? repositoryId;
  const commitSha = repo.commitSha ?? input.index?.commit ?? null;
  const worktreeFingerprint = repo.worktreeFingerprint ?? null;
  const createdAt = input.createdAt ?? new Date(0).toISOString();
  const createdBy = input.createdBy ?? "system-graph";
  const index = input.index ?? {
    snapshotId: sha256("empty"),
    commit: commitSha,
    packages: [],
    files: [],
    coverage: { scanned: 0, skipped: 0, truncated: false, warnings: [] },
  };
  const files = [...(input.files ?? [])].sort((a, b) => compare(a.path, b.path));
  const fileContentByPath = new Map(files.map((f) => [normalizePath(f.path), f.content]));

  const entityMap = new Map();
  const relMap = new Map();
  const contractsDiscovered = new Set();
  const unsupportedSurfaces = new Set();
  const inaccessibleConsumers = new Set(input.inaccessibleConsumers ?? []);
  const warnings = new Set(index.coverage?.warnings ?? []);
  let unknownEdges = 0;

  const repoScope = githubRepoId ? `github:${githubRepoId}` : `repo:${repositoryId}`;
  const wsEntity = addEntity(entityMap, {
    id: entityIdFor("global", "workspace", workspaceId),
    type: "workspace",
    stableKey: `workspace:${workspaceId}`,
    name: workspaceId,
    workspaceId,
    fingerprint: sha256(workspaceId),
    metadata: {},
  });

  const repoEntity = addEntity(entityMap, {
    id: entityIdFor(workspaceId, "repository", repoScope),
    type: "repository",
    stableKey: repoScope,
    name: fullName,
    workspaceId,
    repositoryId,
    githubRepoId,
    path: null,
    fingerprint: sha256(canonicalJson({ repoScope, commitSha, worktreeFingerprint })),
    metadata: { commitSha, worktreeFingerprint },
  });

  addRelationship(relMap, entityMap, {
    id: relationshipIdFor(
      "CONTAINS",
      wsEntity.id,
      repoEntity.id,
      "maintainer_confirmed",
      "workspace",
    ),
    type: "CONTAINS",
    sourceEntityId: wsEntity.id,
    targetEntityId: repoEntity.id,
    state: "Confirmed",
    provenance: {
      category: "maintainer_confirmed",
      source: `workspace:${workspaceId}`,
      extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
    },
    workspaceId,
    repositoryId,
    crossRepository: false,
    metadata: {},
  });

  // 1. Packages from repositoryIndex
  const packageByDir = new Map();
  const packageByName = new Map();
  const sortedPackages = [...(index.packages ?? [])].sort((a, b) =>
    compare(a.directory, b.directory),
  );
  for (const pkg of sortedPackages) {
    const dir = normalizePath(pkg.directory) ?? ".";
    const pkgEntity = addEntity(entityMap, {
      id: entityIdFor(repoScope, "package", `package:${pkg.name}:${dir}`),
      type: "package",
      stableKey: `package:${pkg.name}:${dir}`,
      name: pkg.name,
      workspaceId,
      repositoryId,
      githubRepoId,
      path: dir === "." ? null : dir,
      fingerprint: pkg.hash ?? sha256(canonicalJson(pkg)),
      metadata: {
        directory: dir,
        manager: pkg.manager,
        testRunner: pkg.testRunner,
        scripts: pkg.scripts ?? [],
      },
    });
    packageByDir.set(dir, pkgEntity);
    packageByName.set(pkg.name, pkgEntity);
    addRelationship(relMap, entityMap, {
      id: relationshipIdFor(
        "CONTAINS",
        repoEntity.id,
        pkgEntity.id,
        "package_metadata",
        `${dir === "." ? "" : `${dir}/`}package.json`,
      ),
      type: "CONTAINS",
      sourceEntityId: repoEntity.id,
      targetEntityId: pkgEntity.id,
      state: "Confirmed",
      provenance: {
        category: "package_metadata",
        source: `${dir === "." ? "" : `${dir}/`}package.json`,
        extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
      },
      workspaceId,
      repositoryId,
      crossRepository: false,
      metadata: {},
    });
  }

  // Package-to-package DEPENDS_ON from package.json contents if available
  for (const pkg of sortedPackages) {
    const dir = normalizePath(pkg.directory) ?? ".";
    const manifestPath = dir === "." ? "package.json" : `${dir}/package.json`;
    const content = fileContentByPath.get(manifestPath);
    if (!content) continue;
    const parsed = parsePackageDependencies(content);
    const sourcePkg = packageByDir.get(dir);
    if (!sourcePkg) continue;
    for (const [depName, depInfo] of [...parsed.deps.entries()].sort((a, b) =>
      compare(a[0], b[0]),
    )) {
      const targetPkg = packageByName.get(depName);
      if (targetPkg && targetPkg.id !== sourcePkg.id) {
        addRelationship(relMap, entityMap, {
          id: relationshipIdFor(
            "DEPENDS_ON",
            sourcePkg.id,
            targetPkg.id,
            "package_metadata",
            manifestPath,
          ),
          type: "DEPENDS_ON",
          sourceEntityId: sourcePkg.id,
          targetEntityId: targetPkg.id,
          state: "Confirmed",
          provenance: {
            category: "package_metadata",
            source: manifestPath,
            extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
          },
          workspaceId,
          repositoryId,
          crossRepository: false,
          metadata: { version: depInfo.version, kind: depInfo.kind },
        });
      }
    }
  }

  // 2. Indexed files -> source_definition / test + IMPORTS + TESTS
  const fileEntityByPath = new Map();
  const sortedIndexedFiles = [...(index.files ?? [])].sort((a, b) => compare(a.path, b.path));
  for (const file of sortedIndexedFiles) {
    const path = normalizePath(file.path);
    if (!path) continue;
    const type = file.isTest ? "test" : "source_definition";
    const fileEntity = addEntity(entityMap, {
      id: entityIdFor(repoScope, type, `${type}:${path}`),
      type,
      stableKey: `${type}:${path}`,
      name: path,
      workspaceId,
      repositoryId,
      githubRepoId,
      path,
      fingerprint: file.hash,
      metadata: {
        packageDirectory: file.packageDirectory,
        definitions: file.definitions ?? [],
        tests: file.tests ?? [],
      },
    });
    fileEntityByPath.set(path, fileEntity);
    const ownerPkg = packageByDir.get(file.packageDirectory ?? ".") ?? repoEntity;
    addRelationship(relMap, entityMap, {
      id: relationshipIdFor("CONTAINS", ownerPkg.id, fileEntity.id, "static_ast", path),
      type: "CONTAINS",
      sourceEntityId: ownerPkg.id,
      targetEntityId: fileEntity.id,
      state: "Confirmed",
      provenance: {
        category: "static_ast",
        source: path,
        extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
      },
      workspaceId,
      repositoryId,
      crossRepository: false,
      metadata: {},
    });
  }

  for (const file of sortedIndexedFiles) {
    const path = normalizePath(file.path);
    if (!path) continue;
    const fromEntity = fileEntityByPath.get(path);
    if (!fromEntity) continue;
    for (const imp of file.imports ?? []) {
      if (imp.resolved) {
        const targetPath = normalizePath(imp.resolved);
        const targetEntity = targetPath ? fileEntityByPath.get(targetPath) : null;
        if (targetEntity) {
          const relType = file.isTest && !targetPath.includes(".test.") ? "TESTS" : "IMPORTS";
          addRelationship(relMap, entityMap, {
            id: relationshipIdFor(relType, fromEntity.id, targetEntity.id, "static_ast", path),
            type: relType,
            sourceEntityId: fromEntity.id,
            targetEntityId: targetEntity.id,
            state: "Confirmed",
            provenance: {
              category: "static_ast",
              source: path,
              extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
            },
            workspaceId,
            repositoryId,
            crossRepository: false,
            metadata: { specifier: imp.specifier },
          });
        }
      } else if (imp.specifier && imp.specifier.startsWith(".")) {
        unknownEdges += 1;
        warnings.add(`Unresolved relative import "${imp.specifier}" in ${path}`);
      }
    }
  }

  // 3. Contracts & CODEOWNERS from raw files if provided
  for (const file of files) {
    const path = normalizePath(file.path);
    if (!path) continue;
    if (/(?:^|\/)(?:\.github\/)?CODEOWNERS$/.test(path)) {
      const rules = parseCodeowners(file.content);
      for (const rule of rules) {
        for (const ownerName of rule.owners) {
          const ownerEntity = addEntity(entityMap, {
            id: entityIdFor(workspaceId, "owner", `owner:${ownerName}`),
            type: "owner",
            stableKey: `owner:${ownerName}`,
            name: ownerName,
            workspaceId,
            repositoryId,
            githubRepoId,
            path,
            fingerprint: sha256(ownerName),
            metadata: { pattern: rule.pattern },
          });
          addRelationship(relMap, entityMap, {
            id: relationshipIdFor("OWNED_BY", repoEntity.id, ownerEntity.id, "codeowners", path),
            type: "OWNED_BY",
            sourceEntityId: repoEntity.id,
            targetEntityId: ownerEntity.id,
            state: "Confirmed",
            provenance: {
              category: "codeowners",
              source: path,
              extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
            },
            workspaceId,
            repositoryId,
            crossRepository: false,
            metadata: { pattern: rule.pattern },
          });
        }
      }
    }

    const contractKind = detectContractKind(path);
    if (contractKind) {
      contractsDiscovered.add(path);
      const entityType =
        contractKind === "db_migration"
          ? "migration"
          : contractKind === "db_schema"
            ? "database"
            : contractKind === "asyncapi"
              ? "event"
              : "api";
      const contractEntity = addEntity(entityMap, {
        id: entityIdFor(repoScope, "engineering_contract", `contract:${path}`),
        type: "engineering_contract",
        stableKey: `contract:${path}`,
        name: path,
        workspaceId,
        repositoryId,
        githubRepoId,
        path,
        fingerprint: sha256(file.content ?? path),
        metadata: { kind: contractKind },
      });
      const surfaceEntity = addEntity(entityMap, {
        id: entityIdFor(repoScope, entityType, `${entityType}:${path}`),
        type: entityType,
        stableKey: `${entityType}:${path}`,
        name: path,
        workspaceId,
        repositoryId,
        githubRepoId,
        path,
        fingerprint: sha256(file.content ?? path),
        metadata: { kind: contractKind },
      });
      const provenanceCategory =
        contractKind === "openapi"
          ? "openapi_spec"
          : contractKind === "asyncapi"
            ? "asyncapi_spec"
            : contractKind === "protobuf"
              ? "proto_spec"
              : contractKind === "graphql"
                ? "graphql_spec"
                : "db_schema";
      addRelationship(relMap, entityMap, {
        id: relationshipIdFor(
          "CONTRACT_GOVERNS",
          contractEntity.id,
          surfaceEntity.id,
          provenanceCategory,
          path,
        ),
        type: "CONTRACT_GOVERNS",
        sourceEntityId: contractEntity.id,
        targetEntityId: surfaceEntity.id,
        state: "Confirmed",
        provenance: {
          category: provenanceCategory,
          source: path,
          extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
        },
        workspaceId,
        repositoryId,
        crossRepository: false,
        metadata: { kind: contractKind },
      });
      addRelationship(relMap, entityMap, {
        id: relationshipIdFor("EXPOSES", repoEntity.id, surfaceEntity.id, provenanceCategory, path),
        type: "EXPOSES",
        sourceEntityId: repoEntity.id,
        targetEntityId: surfaceEntity.id,
        state: "Candidate",
        provenance: {
          category: provenanceCategory,
          source: path,
          extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
        },
        workspaceId,
        repositoryId,
        crossRepository: false,
        metadata: {},
      });
    }
  }

  // 4. Optional explicit/external links
  for (const link of input.explicitRelationships ?? []) {
    addRelationship(relMap, entityMap, link);
  }

  const entities = [...entityMap.values()].sort((a, b) => compare(a.id, b.id));
  const relationships = [...relMap.values()].sort((a, b) => compare(a.id, b.id));
  const inputFingerprint = sha256(
    canonicalJson({
      workspaceId,
      repositoryId,
      githubRepoId,
      commitSha,
      worktreeFingerprint,
      indexSnapshotId: index.snapshotId ?? null,
    }),
  );
  const snapshotId = snapshotIdFor({
    workspaceId,
    inputFingerprint,
    extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
    entities: entities.map((e) => ({ id: e.id, fingerprint: e.fingerprint })),
    relationships: relationships.map((r) => ({ id: r.id, state: r.state })),
  });

  return {
    schemaVersion: 1,
    snapshotId,
    workspaceId,
    repositories: [
      {
        repositoryId,
        githubRepoId,
        fullName,
        commitSha,
        worktreeFingerprint,
        indexSnapshotId: index.snapshotId ?? null,
      },
    ],
    inputFingerprint,
    extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
    entities,
    relationships,
    contractsDiscovered: [...contractsDiscovered].sort(compare),
    coverage: {
      scannedFiles: index.coverage?.scanned ?? sortedIndexedFiles.length,
      skippedFiles: index.coverage?.skipped ?? 0,
      truncated: Boolean(index.coverage?.truncated),
      unknownEdges,
      unsupportedSurfaces: [...unsupportedSurfaces].sort(compare),
      inaccessibleConsumers: [...inaccessibleConsumers].sort(compare),
      warnings: [...warnings].sort(compare).slice(0, 100),
    },
    createdAt,
    createdBy,
  };
}

/**
 * Merge multiple repository snapshots into a single workspace-scoped SystemSnapshot,
 * adding cross-repository relationships with explicit provenance and authorization scope.
 */
export function mergeWorkspaceSnapshots(workspaceId, repoSnapshots, crossRepoLinks = [], options = {}) {
  const entityMap = new Map();
  const relMap = new Map();
  const repositories = [];
  const contractsDiscovered = new Set();
  const unsupportedSurfaces = new Set();
  const inaccessibleConsumers = new Set();
  const warnings = new Set();
  let scannedFiles = 0;
  let skippedFiles = 0;
  let truncated = false;
  let unknownEdges = 0;

  for (const snap of [...repoSnapshots].sort((a, b) => compare(a.snapshotId, b.snapshotId))) {
    for (const r of snap.repositories) repositories.push(r);
    for (const e of snap.entities) addEntity(entityMap, { ...e, workspaceId });
    for (const rel of snap.relationships) addRelationship(relMap, entityMap, { ...rel, workspaceId });
    for (const c of snap.contractsDiscovered) contractsDiscovered.add(c);
    for (const u of snap.coverage.unsupportedSurfaces) unsupportedSurfaces.add(u);
    for (const i of snap.coverage.inaccessibleConsumers) inaccessibleConsumers.add(i);
    for (const w of snap.coverage.warnings) warnings.add(w);
    scannedFiles += snap.coverage.scannedFiles;
    skippedFiles += snap.coverage.skippedFiles;
    truncated = truncated || snap.coverage.truncated;
    unknownEdges += snap.coverage.unknownEdges;
  }

  for (const link of crossRepoLinks) {
    addRelationship(relMap, entityMap, {
      ...link,
      workspaceId,
      crossRepository: true,
    });
  }

  const entities = [...entityMap.values()].sort((a, b) => compare(a.id, b.id));
  const relationships = [...relMap.values()].sort((a, b) => compare(a.id, b.id));
  const inputFingerprint = sha256(
    canonicalJson({
      workspaceId,
      repositories: repositories.map((r) => ({
        repositoryId: r.repositoryId,
        commitSha: r.commitSha,
        indexSnapshotId: r.indexSnapshotId,
      })),
    }),
  );
  const snapshotId = snapshotIdFor({
    workspaceId,
    inputFingerprint,
    extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
    entities: entities.map((e) => ({ id: e.id, fingerprint: e.fingerprint })),
    relationships: relationships.map((r) => ({ id: r.id, state: r.state })),
  });

  return {
    schemaVersion: 1,
    snapshotId,
    workspaceId,
    repositories,
    inputFingerprint,
    extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
    entities,
    relationships,
    contractsDiscovered: [...contractsDiscovered].sort(compare),
    coverage: {
      scannedFiles,
      skippedFiles,
      truncated,
      unknownEdges,
      unsupportedSurfaces: [...unsupportedSurfaces].sort(compare),
      inaccessibleConsumers: [...inaccessibleConsumers].sort(compare),
      warnings: [...warnings].sort(compare).slice(0, 100),
    },
    createdAt: options.createdAt ?? new Date(0).toISOString(),
    createdBy: options.createdBy ?? "system-graph-merge",
  };
}

/**
 * Incrementally update a snapshot for changed/removed file entities without rebuilding unrelated
 * entities or relationships.
 */
export function updateSystemSnapshotIncremental(baseSnapshot, delta) {
  const updatedByPath = new Map((delta.updatedFiles ?? []).map((f) => [normalizePath(f.path), f]));
  const removedPaths = new Set((delta.removedPaths ?? []).map(normalizePath).filter(Boolean));
  const removedEntityIds = new Set();

  const entityMap = new Map();
  for (const entity of baseSnapshot.entities) {
    if (entity.path && removedPaths.has(entity.path)) {
      removedEntityIds.add(entity.id);
      continue;
    }
    const updated = entity.path ? updatedByPath.get(entity.path) : null;
    if (updated) {
      entityMap.set(entity.id, {
        ...entity,
        fingerprint: updated.hash ?? sha256(updated.content ?? entity.path),
        metadata: {
          ...entity.metadata,
          ...(updated.metadata ?? {}),
        },
      });
    } else {
      entityMap.set(entity.id, entity);
    }
  }

  for (const added of delta.addedEntities ?? []) {
    addEntity(entityMap, added);
  }

  const relMap = new Map();
  for (const rel of baseSnapshot.relationships) {
    if (removedEntityIds.has(rel.sourceEntityId) || removedEntityIds.has(rel.targetEntityId)) {
      continue;
    }
    if (!entityMap.has(rel.sourceEntityId) || !entityMap.has(rel.targetEntityId)) {
      continue;
    }
    relMap.set(rel.id, rel);
  }

  for (const rel of delta.addedRelationships ?? []) {
    addRelationship(relMap, entityMap, rel);
  }

  const entities = [...entityMap.values()].sort((a, b) => compare(a.id, b.id));
  const relationships = [...relMap.values()].sort((a, b) => compare(a.id, b.id));
  const repositories = delta.commitSha
    ? baseSnapshot.repositories.map((r) =>
        !delta.repositoryId || r.repositoryId === delta.repositoryId
          ? { ...r, commitSha: delta.commitSha }
          : r,
      )
    : baseSnapshot.repositories;

  const inputFingerprint = sha256(
    canonicalJson({
      baseSnapshotId: baseSnapshot.snapshotId,
      repositories,
      updatedPaths: [...updatedByPath.keys()].sort(compare),
      removedPaths: [...removedPaths].sort(compare),
    }),
  );

  const snapshotId = snapshotIdFor({
    workspaceId: baseSnapshot.workspaceId,
    inputFingerprint,
    extractorVersion: SYSTEM_GRAPH_EXTRACTOR_VERSION,
    entities: entities.map((e) => ({ id: e.id, fingerprint: e.fingerprint })),
    relationships: relationships.map((r) => ({ id: r.id, state: r.state })),
  });

  return {
    ...baseSnapshot,
    snapshotId,
    repositories,
    inputFingerprint,
    entities,
    relationships,
    createdAt: delta.createdAt ?? baseSnapshot.createdAt,
    createdBy: delta.createdBy ?? "system-graph-incremental",
  };
}

/**
 * Compare two immutable SystemSnapshots deterministically.
 */
export function diffSystemSnapshots(baseSnapshot, candidateSnapshot) {
  const baseEntities = new Map(baseSnapshot.entities.map((e) => [e.id, e]));
  const candEntities = new Map(candidateSnapshot.entities.map((e) => [e.id, e]));
  const addedEntities = [];
  const removedEntities = [];
  const changedEntities = [];

  for (const [id, ent] of candEntities) {
    const prev = baseEntities.get(id);
    if (!prev) addedEntities.push(ent);
    else if (prev.fingerprint !== ent.fingerprint || prev.name !== ent.name || prev.path !== ent.path) {
      changedEntities.push({ before: prev, after: ent });
    }
  }
  for (const [id, ent] of baseEntities) {
    if (!candEntities.has(id)) removedEntities.push(ent);
  }

  const baseRels = new Map(baseSnapshot.relationships.map((r) => [r.id, r]));
  const candRels = new Map(candidateSnapshot.relationships.map((r) => [r.id, r]));
  const addedRelationships = [];
  const removedRelationships = [];
  const changedRelationships = [];

  for (const [id, rel] of candRels) {
    const prev = baseRels.get(id);
    if (!prev) addedRelationships.push(rel);
    else if (prev.state !== rel.state || canonicalJson(prev.metadata) !== canonicalJson(rel.metadata)) {
      changedRelationships.push({ before: prev, after: rel });
    }
  }
  for (const [id, rel] of baseRels) {
    if (!candRels.has(id)) removedRelationships.push(rel);
  }

  return {
    baseSnapshotId: baseSnapshot.snapshotId,
    candidateSnapshotId: candidateSnapshot.snapshotId,
    addedEntities: addedEntities.sort((a, b) => compare(a.id, b.id)),
    removedEntities: removedEntities.sort((a, b) => compare(a.id, b.id)),
    changedEntities: changedEntities.sort((a, b) => compare(a.after.id, b.after.id)),
    addedRelationships: addedRelationships.sort((a, b) => compare(a.id, b.id)),
    removedRelationships: removedRelationships.sort((a, b) => compare(a.id, b.id)),
    changedRelationships: changedRelationships.sort((a, b) => compare(a.after.id, b.after.id)),
  };
}

/**
 * Bounded, paginated graph query over a SystemSnapshot.
 */
export function querySystemGraph(snapshot, query = {}) {
  const direction = query.direction ?? "both";
  const maxDepth = query.maxDepth ?? 2;
  const limit = query.limit ?? 50;
  const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;

  const entityById = new Map(snapshot.entities.map((e) => [e.id, e]));
  let matchedEntities;
  let matchedRelationships = [];

  const relMatches = (rel) =>
    (!query.relationshipType || rel.type === query.relationshipType) &&
    (!query.state || rel.state === query.state);

  if (query.entityId) {
    const start = entityById.get(query.entityId);
    if (!start) {
      return {
        snapshotId: snapshot.snapshotId,
        entities: [],
        relationships: [],
        nextCursor: null,
        totalEntities: 0,
      };
    }
    const visited = new Set([start.id]);
    const queue = [{ id: start.id, depth: 0 }];
    const relSeen = new Set();

    while (queue.length > 0) {
      const current = queue.shift();
      if (current.depth >= maxDepth) continue;
      for (const rel of snapshot.relationships) {
        if (!relMatches(rel)) continue;
        const outbound = rel.sourceEntityId === current.id;
        const inbound = rel.targetEntityId === current.id;
        if (direction === "outbound" && !outbound) continue;
        if (direction === "inbound" && !inbound) continue;
        if (!outbound && !inbound) continue;
        if (!relSeen.has(rel.id)) {
          relSeen.add(rel.id);
          matchedRelationships.push(rel);
        }
        const neighborId = outbound ? rel.targetEntityId : rel.sourceEntityId;
        if (!visited.has(neighborId)) {
          visited.add(neighborId);
          queue.push({ id: neighborId, depth: current.depth + 1 });
        }
      }
    }
    matchedEntities = [...visited]
      .map((id) => entityById.get(id))
      .filter((e) => e && (!query.entityType || e.type === query.entityType))
      .sort((a, b) => compare(a.id, b.id));
  } else {
    matchedEntities = snapshot.entities
      .filter((e) => !query.entityType || e.type === query.entityType)
      .sort((a, b) => compare(a.id, b.id));
    const entityIds = new Set(matchedEntities.map((e) => e.id));
    matchedRelationships = snapshot.relationships
      .filter(
        (r) => relMatches(r) && (entityIds.has(r.sourceEntityId) || entityIds.has(r.targetEntityId)),
      )
      .sort((a, b) => compare(a.id, b.id));
  }

  const pagedEntities = matchedEntities.slice(offset, offset + limit);
  const pagedIds = new Set(pagedEntities.map((e) => e.id));
  const pagedRelationships = matchedRelationships.filter(
    (r) => pagedIds.has(r.sourceEntityId) || pagedIds.has(r.targetEntityId),
  );
  const nextOffset = offset + limit < matchedEntities.length ? String(offset + limit) : null;

  return {
    snapshotId: snapshot.snapshotId,
    entities: pagedEntities,
    relationships: pagedRelationships,
    nextCursor: nextOffset,
    totalEntities: matchedEntities.length,
  };
}
