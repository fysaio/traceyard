CREATE TABLE system_snapshots (
  workspace_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snapshot_id TEXT NOT NULL,
  input_fingerprint TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  repositories_json TEXT NOT NULL,
  contracts_discovered_json TEXT NOT NULL,
  coverage_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY(workspace_id, snapshot_id)
);

CREATE INDEX system_snapshots_workspace_created
  ON system_snapshots(workspace_id, created_at DESC);

CREATE TABLE system_entities (
  workspace_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  stable_key TEXT NOT NULL,
  name TEXT NOT NULL,
  repository_id TEXT,
  github_repo_id INTEGER,
  path TEXT,
  fingerprint TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  PRIMARY KEY(workspace_id, snapshot_id, entity_id),
  FOREIGN KEY(workspace_id, snapshot_id)
    REFERENCES system_snapshots(workspace_id, snapshot_id) ON DELETE CASCADE
);

CREATE INDEX system_entities_lookup
  ON system_entities(workspace_id, snapshot_id, entity_type, repository_id);

CREATE TABLE system_relationships (
  workspace_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  relationship_id TEXT NOT NULL,
  relationship_type TEXT NOT NULL,
  source_entity_id TEXT NOT NULL,
  target_entity_id TEXT NOT NULL,
  state TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  repository_id TEXT,
  target_repository_id TEXT,
  cross_repository INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL,
  PRIMARY KEY(workspace_id, snapshot_id, relationship_id),
  FOREIGN KEY(workspace_id, snapshot_id)
    REFERENCES system_snapshots(workspace_id, snapshot_id) ON DELETE CASCADE
);

CREATE INDEX system_relationships_source
  ON system_relationships(workspace_id, snapshot_id, source_entity_id, relationship_type);

CREATE INDEX system_relationships_target
  ON system_relationships(workspace_id, snapshot_id, target_entity_id, relationship_type);
