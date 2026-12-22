ALTER TABLE merge_group_events ADD COLUMN candidates_json TEXT;
ALTER TABLE merge_group_events ADD COLUMN membership_complete INTEGER NOT NULL DEFAULT 0;
