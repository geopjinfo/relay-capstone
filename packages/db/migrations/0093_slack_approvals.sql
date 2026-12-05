-- Up Migration
-- Slack interactive approvals (REQ-461, D-1330). A Slack user is linked to one Relay user per
-- workspace through a one-time code, and a decision made from Slack is recorded as that Relay
-- user with `decided_via = 'slack'`, so it carries the user id and role a signed-in decision does.
SET lock_timeout = '5s';

-- The two approvals checks are swapped for wider ones, added NOT VALID: this file runs in one
-- transaction, so the ACCESS EXCLUSIVE lock the ALTERs take lasts until it commits, and it must
-- not scan approvals. 0094 validates them in its own transaction, under SHARE UPDATE EXCLUSIVE,
-- which lets decisions and the worker's pending inserts carry on. Every existing row passed the
-- narrower checks, so it passes these.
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
  -- A Slack decision always names its person and role, since no row was decided from Slack
  -- before this. The user id may go NULL later when the user is deleted (ON DELETE SET NULL).
  AND (decided_via IS DISTINCT FROM 'slack' OR decided_role IS NOT NULL)
) NOT VALID;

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
-- database read can't link an account. A code is spent once, and only before it expires. The
-- Slack names are display text for the console's confirm step, so a person can see whose Slack
-- account a link they were sent would join to theirs; ids decide, names never do.
CREATE TABLE slack_link_codes (
  code_hash         bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  workspace_id      text NOT NULL REFERENCES workspaces (id),
  slack_team_id     text NOT NULL CHECK (slack_team_id ~ '^[A-Z0-9]{1,32}$'),
  slack_user_id     text NOT NULL CHECK (slack_user_id ~ '^[A-Z0-9]{1,32}$'),
  slack_user_name   text NOT NULL CHECK (slack_user_name ~ '^[A-Za-z0-9._-]{1,80}$'),
  slack_team_domain text NOT NULL CHECK (slack_team_domain ~ '^[a-z0-9-]{1,80}$'),
  expires_at        timestamptz NOT NULL,
  used_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
-- At most one unspent code per Slack user: offering again replaces it in one upsert, so two
-- clicks at once can't leave two live codes.
CREATE UNIQUE INDEX slack_link_codes_live_key
  ON slack_link_codes (workspace_id, slack_team_id, slack_user_id) WHERE used_at IS NULL;
-- For the sweep of old codes each offer does.
CREATE INDEX slack_link_codes_expires_idx ON slack_link_codes (workspace_id, expires_at);

GRANT SELECT, INSERT, DELETE ON slack_user_links TO relay_api;
GRANT UPDATE (user_id, linked_at) ON slack_user_links TO relay_api;
GRANT SELECT, INSERT, DELETE ON slack_link_codes TO relay_api;
GRANT UPDATE (code_hash, slack_user_name, slack_team_domain, expires_at, created_at, used_at)
  ON slack_link_codes TO relay_api;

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
