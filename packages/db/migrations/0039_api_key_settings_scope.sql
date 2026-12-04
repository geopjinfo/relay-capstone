-- Up Migration
-- Runtime settings API keys (REQ-446, D-685). Existing keys keep their scopes.
SET lock_timeout = '5s';

ALTER TABLE api_keys
  DROP CONSTRAINT api_keys_scopes_check,
  ADD CONSTRAINT api_keys_scopes_check CHECK (
    cardinality(scopes) >= 1
    AND scopes <@ ARRAY['workflows:read', 'workflows:write', 'runs:read', 'runs:write',
                        'approvals:read', 'approvals:decide', 'settings:manage']::text[]
  ) NOT VALID;

-- Validate the existing rows separately from installing the check for new writes.
ALTER TABLE api_keys VALIDATE CONSTRAINT api_keys_scopes_check;
