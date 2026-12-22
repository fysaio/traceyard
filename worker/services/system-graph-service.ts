import {
  systemSnapshotSchema,
  type GraphQuery,
  type SystemEntity,
  type SystemRelationship,
  type SystemSnapshot,
} from "../../shared/contracts/system-graph";
import {
  diffSystemSnapshots,
  querySystemGraph,
} from "../../packages/core/src/system-graph.mjs";
import { conflict, notFound } from "../api/errors";
import { nowIso } from "../lib/time";

export async function saveSystemSnapshot(
  db: D1Database,
  workspaceId: string,
  snapshot: SystemSnapshot,
  projectId?: string,
): Promise<SystemSnapshot> {
  const parsed = systemSnapshotSchema.parse({ ...snapshot, workspaceId });
  const existing = await db
    .prepare(
      "SELECT input_fingerprint, extractor_version FROM system_snapshots WHERE workspace_id=? AND snapshot_id=?",
    )
    .bind(workspaceId, parsed.snapshotId)
    .first<{ input_fingerprint: string; extractor_version: string }>();

  if (existing) {
    if (
      existing.input_fingerprint !== parsed.inputFingerprint ||
      existing.extractor_version !== parsed.extractorVersion
    ) {
      throw conflict(
        "SNAPSHOT_IMMUTABLE",
        "An immutable system snapshot cannot be overwritten with different inputs.",
      );
    }
    return parsed;
  }

  // Validate that all relationships reference entities in this snapshot.
  const entityIds = new Set(parsed.entities.map((e) => e.id));
  for (const rel of parsed.relationships) {
    if (!entityIds.has(rel.sourceEntityId) || !entityIds.has(rel.targetEntityId)) {
      throw conflict(
        "INVALID_RELATIONSHIP_REF",
        `Relationship ${rel.id} references an entity not present in snapshot ${parsed.snapshotId}.`,
      );
    }
  }

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO system_snapshots(
          workspace_id, snapshot_id, project_id, input_fingerprint, extractor_version,
          repositories_json, contracts_discovered_json, coverage_json, created_at, created_by
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        workspaceId,
        parsed.snapshotId,
        projectId ?? null,
        parsed.inputFingerprint,
        parsed.extractorVersion,
        JSON.stringify(parsed.repositories),
        JSON.stringify(parsed.contractsDiscovered),
        JSON.stringify(parsed.coverage),
        parsed.createdAt || nowIso(),
        parsed.createdBy,
      ),
  ];

  for (const ent of parsed.entities) {
    statements.push(
      db
        .prepare(
          `INSERT INTO system_entities(
            workspace_id, snapshot_id, entity_id, entity_type, stable_key, name,
            repository_id, github_repo_id, path, fingerprint, metadata_json
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          workspaceId,
          parsed.snapshotId,
          ent.id,
          ent.type,
          ent.stableKey,
          ent.name,
          ent.repositoryId ?? null,
          ent.githubRepoId ?? null,
          ent.path ?? null,
          ent.fingerprint,
          JSON.stringify(ent.metadata),
        ),
    );
  }

  for (const rel of parsed.relationships) {
    statements.push(
      db
        .prepare(
          `INSERT INTO system_relationships(
            workspace_id, snapshot_id, relationship_id, relationship_type,
            source_entity_id, target_entity_id, state, provenance_json,
            repository_id, target_repository_id, cross_repository, metadata_json
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          workspaceId,
          parsed.snapshotId,
          rel.id,
          rel.type,
          rel.sourceEntityId,
          rel.targetEntityId,
          rel.state,
          JSON.stringify(rel.provenance),
          rel.repositoryId ?? null,
          rel.targetRepositoryId ?? null,
          rel.crossRepository ? 1 : 0,
          JSON.stringify(rel.metadata),
        ),
    );
  }

  // D1 batch limit safety: chunk into batches of 50
  for (let i = 0; i < statements.length; i += 50) {
    await db.batch(statements.slice(i, i + 50));
  }

  return parsed;
}

export async function getSystemSnapshot(
  db: D1Database,
  workspaceId: string,
  snapshotId?: string,
  projectId?: string,
): Promise<SystemSnapshot> {
  const row = snapshotId
    ? projectId
      ? await db
          .prepare(
            "SELECT * FROM system_snapshots WHERE workspace_id=? AND snapshot_id=? AND project_id=?",
          )
          .bind(workspaceId, snapshotId, projectId)
          .first<{
            workspace_id: string;
            snapshot_id: string;
            input_fingerprint: string;
            extractor_version: string;
            repositories_json: string;
            contracts_discovered_json: string;
            coverage_json: string;
            created_at: string;
            created_by: string;
          }>()
      : await db
          .prepare("SELECT * FROM system_snapshots WHERE workspace_id=? AND snapshot_id=?")
          .bind(workspaceId, snapshotId)
          .first<{
            workspace_id: string;
            snapshot_id: string;
            input_fingerprint: string;
            extractor_version: string;
            repositories_json: string;
            contracts_discovered_json: string;
            coverage_json: string;
            created_at: string;
            created_by: string;
          }>()
    : projectId
      ? await db
          .prepare(
            "SELECT * FROM system_snapshots WHERE workspace_id=? AND project_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .bind(workspaceId, projectId)
          .first<{
            workspace_id: string;
            snapshot_id: string;
            input_fingerprint: string;
            extractor_version: string;
            repositories_json: string;
            contracts_discovered_json: string;
            coverage_json: string;
            created_at: string;
            created_by: string;
          }>()
      : await db
          .prepare(
            "SELECT * FROM system_snapshots WHERE workspace_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .bind(workspaceId)
          .first<{
            workspace_id: string;
            snapshot_id: string;
            input_fingerprint: string;
            extractor_version: string;
            repositories_json: string;
            contracts_discovered_json: string;
            coverage_json: string;
            created_at: string;
            created_by: string;
          }>();

  if (!row) throw notFound("System snapshot not found.");

  const entityRows = await db
    .prepare("SELECT * FROM system_entities WHERE workspace_id=? AND snapshot_id=? ORDER BY entity_id")
    .bind(workspaceId, row.snapshot_id)
    .all<{
      entity_id: string;
      entity_type: SystemEntity["type"];
      stable_key: string;
      name: string;
      repository_id: string | null;
      github_repo_id: number | null;
      path: string | null;
      fingerprint: string;
      metadata_json: string;
    }>();

  const relRows = await db
    .prepare(
      "SELECT * FROM system_relationships WHERE workspace_id=? AND snapshot_id=? ORDER BY relationship_id",
    )
    .bind(workspaceId, row.snapshot_id)
    .all<{
      relationship_id: string;
      relationship_type: SystemRelationship["type"];
      source_entity_id: string;
      target_entity_id: string;
      state: SystemRelationship["state"];
      provenance_json: string;
      repository_id: string | null;
      target_repository_id: string | null;
      cross_repository: number;
      metadata_json: string;
    }>();

  const entities: SystemEntity[] = entityRows.results.map((e) => ({
    id: e.entity_id,
    type: e.entity_type,
    stableKey: e.stable_key,
    name: e.name,
    workspaceId: row.workspace_id,
    ...(e.repository_id ? { repositoryId: e.repository_id } : {}),
    githubRepoId: e.github_repo_id,
    path: e.path,
    fingerprint: e.fingerprint,
    metadata: JSON.parse(e.metadata_json),
  }));

  const relationships: SystemRelationship[] = relRows.results.map((r) => ({
    id: r.relationship_id,
    type: r.relationship_type,
    sourceEntityId: r.source_entity_id,
    targetEntityId: r.target_entity_id,
    state: r.state,
    provenance: JSON.parse(r.provenance_json),
    workspaceId: row.workspace_id,
    ...(r.repository_id ? { repositoryId: r.repository_id } : {}),
    ...(r.target_repository_id ? { targetRepositoryId: r.target_repository_id } : {}),
    crossRepository: Boolean(r.cross_repository),
    metadata: JSON.parse(r.metadata_json),
  }));

  return {
    schemaVersion: 1,
    snapshotId: row.snapshot_id,
    workspaceId: row.workspace_id,
    repositories: JSON.parse(row.repositories_json),
    inputFingerprint: row.input_fingerprint,
    extractorVersion: row.extractor_version,
    entities,
    relationships,
    contractsDiscovered: JSON.parse(row.contracts_discovered_json),
    coverage: JSON.parse(row.coverage_json),
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export async function queryPersistedSystemGraph(
  db: D1Database,
  workspaceId: string,
  query: Partial<GraphQuery>,
  projectId?: string,
) {
  const snapshot = await getSystemSnapshot(db, workspaceId, query.snapshotId, projectId);
  return querySystemGraph(snapshot, query);
}

export async function comparePersistedSystemSnapshots(
  db: D1Database,
  workspaceId: string,
  baseSnapshotId: string,
  candidateSnapshotId: string,
) {
  const [base, candidate] = await Promise.all([
    getSystemSnapshot(db, workspaceId, baseSnapshotId),
    getSystemSnapshot(db, workspaceId, candidateSnapshotId),
  ]);
  return diffSystemSnapshots(base, candidate);
}
