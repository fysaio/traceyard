-- Hardening migration: contract approved_version_id binding, append-only evidence
-- and decision history, merge_group composition linkage, and optional project scoping.

ALTER TABLE engineering_contracts ADD COLUMN approved_version_id TEXT;
ALTER TABLE engineering_contracts ADD COLUMN project_id TEXT;
ALTER TABLE system_snapshots ADD COLUMN project_id TEXT;
ALTER TABLE change_records ADD COLUMN project_id TEXT;
ALTER TABLE merge_group_events ADD COLUMN composition_id TEXT;

CREATE TABLE assessment_evidence_history (
  entry_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  assessment_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  obligation_id TEXT,
  accepted INTEGER NOT NULL CHECK(accepted IN (0, 1)),
  resulting_status TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,
  commit_sha TEXT,
  policy_fingerprint TEXT NOT NULL,
  actor TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id, assessment_id)
    REFERENCES change_records(workspace_id, assessment_id) ON DELETE CASCADE
);

CREATE INDEX assessment_evidence_history_parent
  ON assessment_evidence_history(workspace_id, assessment_id, recorded_at ASC);

CREATE TABLE assessment_decision_history (
  decision_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  assessment_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('SATISFIED', 'VIOLATION', 'INSUFFICIENT_EVIDENCE', 'AUTHORIZED_EXCEPTION')),
  trigger_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  policy_fingerprint TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  obligation_summary_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id, assessment_id)
    REFERENCES change_records(workspace_id, assessment_id) ON DELETE CASCADE
);

CREATE INDEX assessment_decision_history_parent
  ON assessment_decision_history(workspace_id, assessment_id, recorded_at ASC);
