ALTER TABLE merge_group_events ADD COLUMN assessment_id TEXT;
ALTER TABLE merge_group_events ADD COLUMN base_tree_sha TEXT;
ALTER TABLE merge_group_events ADD COLUMN head_tree_sha TEXT;
ALTER TABLE merge_group_events ADD COLUMN diff_fingerprint TEXT;
ALTER TABLE merge_group_events ADD COLUMN aggregate_diff_json TEXT;
ALTER TABLE merge_group_events ADD COLUMN tree_complete INTEGER NOT NULL DEFAULT 0;
ALTER TABLE merge_group_events ADD COLUMN pr_attribution_json TEXT;

CREATE INDEX merge_group_events_assessment
  ON merge_group_events(assessment_id);

ALTER TABLE change_records ADD COLUMN aggregate_diff_fingerprint TEXT;
ALTER TABLE change_records ADD COLUMN base_commit TEXT;
ALTER TABLE change_records ADD COLUMN base_tree_sha TEXT;
ALTER TABLE change_records ADD COLUMN head_tree_sha TEXT;
