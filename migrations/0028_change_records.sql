CREATE TABLE change_records (
  assessment_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL,
  candidate_commit TEXT,
  worktree_fingerprint TEXT,
  snapshot_id TEXT NOT NULL,
  policy_fingerprint TEXT NOT NULL,
  compiler_version TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('SATISFIED', 'VIOLATION', 'INSUFFICIENT_EVIDENCE', 'AUTHORIZED_EXCEPTION')),
  superseded_by_assessment_id TEXT,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, assessment_id)
);

CREATE INDEX change_records_repo_created
  ON change_records(workspace_id, repository_id, created_at DESC);

CREATE TABLE proof_obligations (
  obligation_id TEXT NOT NULL,
  assessment_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  validation_type TEXT NOT NULL,
  requirement_ref TEXT NOT NULL,
  obligation_json TEXT NOT NULL,
  PRIMARY KEY(workspace_id, assessment_id, obligation_id),
  FOREIGN KEY(workspace_id, assessment_id)
    REFERENCES change_records(workspace_id, assessment_id) ON DELETE CASCADE
);

CREATE TABLE assurance_evidence (
  evidence_id TEXT NOT NULL,
  assessment_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL,
  claim TEXT NOT NULL,
  commit_sha TEXT,
  worktree_fingerprint TEXT,
  policy_fingerprint TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, assessment_id, evidence_id),
  FOREIGN KEY(workspace_id, assessment_id)
    REFERENCES change_records(workspace_id, assessment_id) ON DELETE CASCADE
);

CREATE TABLE authorized_exceptions (
  exception_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  assessment_id TEXT NOT NULL,
  authorized_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  scope TEXT NOT NULL,
  policy_fingerprint TEXT NOT NULL,
  obligation_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, exception_id),
  FOREIGN KEY(workspace_id, assessment_id)
    REFERENCES change_records(workspace_id, assessment_id) ON DELETE CASCADE
);

CREATE TABLE assessment_events (
  event_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  assessment_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id, assessment_id)
    REFERENCES change_records(workspace_id, assessment_id) ON DELETE CASCADE
);

CREATE TABLE repository_assurance_policies (
  workspace_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  policy_fingerprint TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, repository_id)
);
