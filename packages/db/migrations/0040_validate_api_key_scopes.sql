-- Up Migration
-- Validate in a separate transaction so the scan takes only SHARE UPDATE EXCLUSIVE after 0039 releases ACCESS EXCLUSIVE.
ALTER TABLE api_keys VALIDATE CONSTRAINT api_keys_scopes_check;
