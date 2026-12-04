-- Up Migration
-- Install the expanded scope check under lock_timeout and release ACCESS EXCLUSIVE before 0040 scans existing rows (REQ-446, D-685).
SET lock_timeout = '5s';

ALTER TABLE api_keys
  DROP CONSTRAINT api_keys_scopes_check,
  ADD CONSTRAINT api_keys_scopes_check CHECK (
    cardinality(scopes) >= 1
    AND scopes <@ ARRAY['workflows:read', 'workflows:write', 'runs:read', 'runs:write',
                        'approvals:read', 'approvals:decide', 'settings:manage']::text[]
  ) NOT VALID;
