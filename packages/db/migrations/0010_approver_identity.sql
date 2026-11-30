-- Up Migration
-- Approver identity (REQ-214, D-292). A decision now records who made it and how: the Relay
-- user for a signed-in person (with the role they held on that workflow), or the key id for an
-- API key, and an optional comment. `decided_by` keeps its v1 meaning and its D-020 CHECK, so
-- a demo-token decision is the v1 row exactly. A run records the user who started it by hand, so
-- the optional no-self-approval rule can refuse that person (off by default).
SET lock_timeout = '5s';

-- Nullable columns with no default: a catalog-only change, no table rewrite.
ALTER TABLE approvals ADD COLUMN decided_via text
  CHECK (decided_via IN ('demo_token', 'api_key', 'session'));
-- A deleted user leaves the id string in decided_by, so the decision still names them.
ALTER TABLE approvals ADD COLUMN decided_by_user_id text REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE approvals ADD COLUMN decided_role text
  CHECK (decided_role IN ('owner', 'admin', 'editor', 'approver', 'viewer'));
ALTER TABLE approvals ADD COLUMN comment text CHECK (char_length(comment) BETWEEN 1 AND 1000);
-- Only a decision carries these, so the worker's pending insert can't set them (D-020), and a
-- person's role is recorded only with a person.
ALTER TABLE approvals ADD CONSTRAINT approvals_decision_identity_check CHECK (
  (status IN ('approved', 'rejected') OR
    (decided_via IS NULL AND decided_by_user_id IS NULL AND decided_role IS NULL AND comment IS NULL))
  AND (decided_role IS NULL OR decided_via = 'session')
  AND (decided_by_user_id IS NULL OR decided_via = 'session')
) NOT VALID;
-- Existing rows have none of the new columns set, so validation only reads.
ALTER TABLE approvals VALIDATE CONSTRAINT approvals_decision_identity_check;
CREATE INDEX approvals_decided_by_user_idx ON approvals (decided_by_user_id)
  WHERE decided_by_user_id IS NOT NULL;

ALTER TABLE runs ADD COLUMN triggered_by_user_id text REFERENCES users (id) ON DELETE SET NULL;
CREATE INDEX runs_triggered_by_user_idx ON runs (triggered_by_user_id)
  WHERE triggered_by_user_id IS NOT NULL;
