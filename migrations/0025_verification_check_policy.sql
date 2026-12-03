ALTER TABLE investigation_verifications ADD COLUMN scope TEXT NOT NULL DEFAULT 'FOCUSED';
ALTER TABLE investigation_verifications ADD COLUMN required_check_policy_ref_json TEXT;
ALTER TABLE investigation_verifications ADD COLUMN required_check_policy_binding_json TEXT;
