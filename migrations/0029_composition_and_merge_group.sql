CREATE TABLE composition_assessments (
  composition_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL,
  merge_group_commit TEXT NOT NULL,
  base_commit TEXT,
  outcome TEXT NOT NULL CHECK(outcome IN ('SATISFIED', 'VIOLATION', 'INSUFFICIENT_EVIDENCE', 'AUTHORIZED_EXCEPTION')),
  assessment_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, composition_id)
);

CREATE INDEX composition_assessments_merge_group
  ON composition_assessments(workspace_id, repository_id, merge_group_commit, created_at DESC);

CREATE TABLE merge_group_events (
  event_id TEXT PRIMARY KEY,
  repository_id INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  base_sha TEXT,
  head_ref TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'RECEIVED',
  created_at TEXT NOT NULL
);
