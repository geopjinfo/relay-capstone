-- Up Migration
-- Teams approvals, part three (REQ-462, D-1357). A Teams user (their Entra tenant and object id)
-- is linked to one Relay user per workspace through a one-time code, as Slack users are (0062),
-- and a decision made from a Teams card is recorded as that Relay user with
-- `decided_via = 'teams'`, carrying the user id and role a signed-in decision does.
SET lock_timeout = '5s';

-- Swapped for wider checks, NOT VALID, for the reason 0062 gives: this file holds ACCESS
-- EXCLUSIVE on approvals until it commits, so it must not scan them. 0075 validates.
ALTER TABLE approvals DROP CONSTRAINT approvals_decided_via_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_decided_via_check
  CHECK (decided_via IN ('demo_token', 'api_key', 'session', 'slack', 'teams')) NOT VALID;
ALTER TABLE approvals DROP CONSTRAINT approvals_decision_identity_check;
-- As 0062's, with a Teams decision named like a Slack one: a person, with their role.
ALTER TABLE approvals ADD CONSTRAINT approvals_decision_identity_check CHECK (
  (status IN ('approved', 'rejected') OR
    (decided_via IS NULL AND decided_by_user_id IS NULL AND decided_role IS NULL AND comment IS NULL))
  AND (decided_role IS NULL
    OR (decided_via IS NOT NULL AND decided_via IN ('session', 'slack', 'teams')))
  AND (decided_by_user_id IS NULL
    OR (decided_via IS NOT NULL AND decided_via IN ('session', 'slack', 'teams')))
  AND (decided_via IS DISTINCT FROM 'slack' OR decided_role IS NOT NULL)
  AND (decided_via IS DISTINCT FROM 'teams' OR decided_role IS NOT NULL)
) NOT VALID;

-- Which Relay user a Teams user acts as here. The Entra object id is stable for the person in
-- their tenant, unlike Teams' per-bot user id. Deleting the user removes the link; a removed
-- membership leaves it, and the decision refuses a non-member at press time.
CREATE TABLE teams_user_links (
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  tenant_id     text NOT NULL
    CHECK (tenant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  aad_object_id text NOT NULL
    CHECK (aad_object_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  linked_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, tenant_id, aad_object_id)
);
CREATE INDEX teams_user_links_user_idx ON teams_user_links (user_id);

-- One-time codes offered to an unlinked Teams user; only the SHA-256 is kept, spent once,
-- before it expires. The name is display text for the console's confirm step; ids decide.
CREATE TABLE teams_link_codes (
  code_hash     bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  tenant_id     text NOT NULL
    CHECK (tenant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  aad_object_id text NOT NULL
    CHECK (aad_object_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  user_name     text NOT NULL CHECK (char_length(user_name) BETWEEN 1 AND 200),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
-- At most one unspent code per Teams user: a second offer replaces it in one upsert.
CREATE UNIQUE INDEX teams_link_codes_live_key
  ON teams_link_codes (workspace_id, tenant_id, aad_object_id) WHERE used_at IS NULL;
-- For the sweep of old codes each offer does.
CREATE INDEX teams_link_codes_expires_idx ON teams_link_codes (workspace_id, expires_at);

GRANT SELECT, INSERT, DELETE ON teams_user_links TO relay_api;
GRANT UPDATE (user_id, linked_at) ON teams_user_links TO relay_api;
GRANT SELECT, INSERT, DELETE ON teams_link_codes TO relay_api;
GRANT UPDATE (code_hash, user_name, expires_at, created_at, used_at)
  ON teams_link_codes TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE teams_user_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY teams_user_links_api ON teams_user_links FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY teams_user_links_api_workspace ON teams_user_links AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE teams_link_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY teams_link_codes_api ON teams_link_codes FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY teams_link_codes_api_workspace ON teams_link_codes AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
