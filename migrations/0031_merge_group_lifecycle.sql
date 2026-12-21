ALTER TABLE merge_group_events ADD COLUMN constituent_prs_json TEXT;
ALTER TABLE merge_group_events ADD COLUMN check_run_id INTEGER;
ALTER TABLE merge_group_events ADD COLUMN outcome TEXT;
ALTER TABLE merge_group_events ADD COLUMN error_message TEXT;
ALTER TABLE merge_group_events ADD COLUMN updated_at TEXT;

CREATE UNIQUE INDEX merge_group_events_repo_sha
  ON merge_group_events(repository_id, head_sha);
