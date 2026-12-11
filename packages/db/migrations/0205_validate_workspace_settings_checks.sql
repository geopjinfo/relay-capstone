-- Up Migration
-- Validate after 0204 commits so the scans take SHARE UPDATE EXCLUSIVE instead of ACCESS EXCLUSIVE.
SET lock_timeout = '5s';

ALTER TABLE workspace_settings VALIDATE CONSTRAINT workspace_settings_key_check;
ALTER TABLE workspace_settings VALIDATE CONSTRAINT workspace_settings_changed_by_check;
ALTER TABLE workspace_settings VALIDATE CONSTRAINT workspace_settings_value_size_check;
