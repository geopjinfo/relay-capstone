-- Up Migration
-- Slack interactive approvals (REQ-461, D-1330). A Slack user is linked to one Relay user per
-- workspace through a one-time code, and a decision made from Slack is recorded as that Relay
-- user with `decided_via = 'slack'`, so it carries the user id and role a signed-in decision does.
SET lock_timeout = '5s';

-- The two approvals checks are swapped for wider ones. Each is added NOT VALID, so the ACCESS
-- EXCLUSIVE lock the ALTER takes is held only for the catalog change; VALIDATE then scans under
-- SHARE UPDATE EXCLUSIVE, which lets decisions and the worker's pending inserts carry on. Every
-- existing row passed the narrower checks, so it passes these.
ALTER TABLE approvals DROP CONSTRAINT approvals_decided_via_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_decided_via_check
  CHECK (decided_via IN ('demo_token', 'api_key', 'session', 'slack')) NOT VALID;
ALTER TABLE approvals DROP CONSTRAINT approvals_decision_identity_check;
-- As 0013's, with a Slack decision named like a session one: a person, with their role. The IS
-- NOT NULL is there because a CHECK that comes out NULL passes, and `NULL IN (...)` is NULL.
ALTER TABLE approvals ADD CONSTRAINT approvals_decision_identity_check CHECK (
  (status IN ('approved', 'rejected') OR
    (decided_via IS NULL AND decided_by_user_id IS NULL AND decided_role IS NULL AND comment IS NULL))
  AND (decided_role IS NULL OR (decided_via IS NOT NULL AND decided_via IN ('session', 'slack')))
  AND (decided_by_user_id IS NULL
    OR (decided_via IS NOT NULL AND decided_via IN ('session', 'slack')))
) NOT VALID;
ALTER TABLE approvals VALIDATE CONSTRAINT approvals_decided_via_check;
ALTER TABLE approvals VALIDATE CONSTRAINT approvals_decision_identity_check;

-- Which Relay user a Slack user acts as here. One Relay user may link several Slack accounts;
-- a Slack account links to one Relay user per workspace. Deleting the user removes the link; a
-- removed membership leaves it, and the decision refuses a non-member at click time.
CREATE TABLE slack_user_links (
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  slack_team_id text NOT NULL CHECK (slack_team_id ~ '^[A-Z0-9]{1,32}$'),
  slack_user_id text NOT NULL CHECK (slack_user_id ~ '^[A-Z0-9]{1,32}$'),
  user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  linked_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, slack_team_id, slack_user_id)
);
CREATE INDEX slack_user_links_user_idx ON slack_user_links (user_id);

-- One-time codes offered to an unlinked Slack user. Only the SHA-256 of the code is kept, so a
-- database read can't link an account. A code is spent once, and only before it expires.
CREATE TABLE slack_link_codes (
  code_hash     bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  slack_team_id text NOT NULL CHECK (slack_team_id ~ '^[A-Z0-9]{1,32}$'),
  slack_user_id text NOT NULL CHECK (slack_user_id ~ '^[A-Z0-9]{1,32}$'),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX slack_link_codes_expires_idx ON slack_link_codes (expires_at);

GRANT SELECT, INSERT, DELETE ON slack_user_links TO relay_api;
GRANT UPDATE (user_id, linked_at) ON slack_user_links TO relay_api;
GRANT SELECT, INSERT, DELETE ON slack_link_codes TO relay_api;
GRANT UPDATE (used_at) ON slack_link_codes TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE slack_user_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY slack_user_links_api ON slack_user_links FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY slack_user_links_api_workspace ON slack_user_links AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE slack_link_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY slack_link_codes_api ON slack_link_codes FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY slack_link_codes_api_workspace ON slack_link_codes AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
