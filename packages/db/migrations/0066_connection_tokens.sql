-- Up Migration
-- OAuth2 client-credentials connections (REQ-466 part one, D-1343). The type joins the checks on
-- both connection tables; each holds one row per connection or version, so the swap scans little
-- under its lock. connection_tokens caches one sealed access token per version for the workers,
-- with a refresh lease so one worker at a time calls the token endpoint, and no transaction stays
-- open across that call: the lease is taken in one statement and the token stored, fenced on the
-- lease, in another.
SET lock_timeout = '5s';

ALTER TABLE connections
  DROP CONSTRAINT connections_type_check,
  ADD CONSTRAINT connections_type_check
    CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac', 'oauth2_client_credentials'));
ALTER TABLE connection_versions
  DROP CONSTRAINT connection_versions_type_check,
  ADD CONSTRAINT connection_versions_type_check
    CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac', 'oauth2_client_credentials'));

CREATE TABLE connection_tokens (
  workspace_id     text NOT NULL,
  name             text NOT NULL,
  version          integer NOT NULL,
  -- Sealed under the workspace data key, bound to the workspace, the name and the version.
  ciphertext       bytea,
  expires_at       timestamptz,
  -- When to stop sending it: a minute before expiry, or halfway for a token that lives shorter.
  refresh_at       timestamptz,
  lease_owner      text CHECK (char_length(lease_owner) <= 200),
  lease_expires_at timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT connection_tokens_pkey PRIMARY KEY (workspace_id, name, version),
  CONSTRAINT connection_tokens_version_fkey FOREIGN KEY (workspace_id, name, version)
    REFERENCES connection_versions (workspace_id, name, version),
  CONSTRAINT connection_tokens_token_pair CHECK (
    (ciphertext IS NULL) = (expires_at IS NULL) AND (expires_at IS NULL) = (refresh_at IS NULL)
    AND (refresh_at IS NULL OR refresh_at <= expires_at)
  ),
  CONSTRAINT connection_tokens_lease_pair
    CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
);

-- Only workers touch the cache, in any workspace, as they read connections; nothing deletes a row
-- (a version is never deleted either). The api has no grant: a check fetches its own token.
GRANT SELECT, INSERT ON connection_tokens TO relay_worker;
GRANT UPDATE (ciphertext, expires_at, refresh_at, lease_owner, lease_expires_at, updated_at)
  ON connection_tokens TO relay_worker;
ALTER TABLE connection_tokens ENABLE ROW LEVEL SECURITY;
CREATE POLICY connection_tokens_worker ON connection_tokens FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
-- Held to the api's workspace like every tenant table (REQ-219), though the api has no grant.
CREATE POLICY connection_tokens_api_workspace ON connection_tokens AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
