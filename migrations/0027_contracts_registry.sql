CREATE TABLE engineering_contracts (
  contract_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  contract_type TEXT NOT NULL,
  format TEXT NOT NULL,
  repository_id TEXT,
  source_path TEXT,
  owner_identity TEXT,
  approval_status TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  latest_version_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, contract_id)
);

CREATE INDEX engineering_contracts_repo
  ON engineering_contracts(workspace_id, repository_id, contract_type);

CREATE TABLE contract_versions (
  version_id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  content_fingerprint TEXT NOT NULL,
  normalized_json TEXT NOT NULL,
  raw_spec_json TEXT NOT NULL,
  source_commit_sha TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, version_id),
  FOREIGN KEY(workspace_id, contract_id)
    REFERENCES engineering_contracts(workspace_id, contract_id) ON DELETE CASCADE,
  UNIQUE(workspace_id, contract_id, version_number)
);

CREATE INDEX contract_versions_fingerprint
  ON contract_versions(workspace_id, contract_id, content_fingerprint);

CREATE TABLE contract_approvals (
  approval_id TEXT PRIMARY KEY,
  contract_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  actor_identity TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK(actor_kind IN ('maintainer', 'agent', 'system')),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id, contract_id)
    REFERENCES engineering_contracts(workspace_id, contract_id) ON DELETE CASCADE
);

CREATE TABLE contract_bindings (
  binding_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('provider', 'consumer')),
  repository_id TEXT NOT NULL,
  entity_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id, contract_id)
    REFERENCES engineering_contracts(workspace_id, contract_id) ON DELETE CASCADE
);
