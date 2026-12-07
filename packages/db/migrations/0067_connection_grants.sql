-- Up Migration
-- OAuth2 authorization-code connections (REQ-466 part two, D-1345). The type joins the checks on
-- both connection tables. connection_grants holds one person's consent per connection: the
-- sealed access and refresh tokens, the client they were issued to, and a refresh lease so one
-- worker at a time uses the refresh token. The api writes a grant at consent and disconnect;
-- workers refresh it. Neither keeps a transaction open across a token call.
SET lock_timeout = '5s';

ALTER TABLE connections
  DROP CONSTRAINT connections_type_check,
  ADD CONSTRAINT connections_type_check
    CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac', 'oauth2_client_credentials',
                    'oauth2_authorization_code'));
ALTER TABLE connection_versions
  DROP CONSTRAINT connection_versions_type_check,
  ADD CONSTRAINT connection_versions_type_check
    CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac', 'oauth2_client_credentials',
                    'oauth2_authorization_code'));

CREATE TABLE connection_grants (
  workspace_id      text NOT NULL,
  name              text NOT NULL,
  -- What the tokens were issued to; a version with another client or token URL can't use them.
  client_id         text NOT NULL CHECK (char_length(client_id) <= 256),
  token_url         text NOT NULL CHECK (char_length(token_url) <= 2048),
  granted_version   integer NOT NULL,
  granted_by        text,
  granted_at        timestamptz NOT NULL DEFAULT now(),
  status            text NOT NULL CHECK (status IN ('granted', 'revoked')),
  revoked_reason    text CHECK (revoked_reason IN ('disconnected', 'invalid_grant', 'expired')),
  revoked_at        timestamptz,
  -- Sealed under the workspace data key, bound to the workspace, the name and which token it is.
  access_ciphertext  bytea,
  refresh_ciphertext bytea,
  expires_at        timestamptz,
  refresh_at        timestamptz,
  lease_owner       text CHECK (char_length(lease_owner) <= 200),
  lease_expires_at  timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT connection_grants_pkey PRIMARY KEY (workspace_id, name),
  CONSTRAINT connection_grants_connection_fkey FOREIGN KEY (workspace_id, name)
    REFERENCES connections (workspace_id, name),
  CONSTRAINT connection_grants_access_pair CHECK (
    (access_ciphertext IS NULL) = (expires_at IS NULL) AND (expires_at IS NULL) = (refresh_at IS NULL)
    AND (refresh_at IS NULL OR refresh_at <= expires_at)
  ),
  CONSTRAINT connection_grants_lease_pair
    CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  -- A revoked grant holds no token and says why; a live one has no revocation.
  CONSTRAINT connection_grants_revoked CHECK (
    (status = 'revoked') = (revoked_reason IS NOT NULL)
    AND (revoked_reason IS NULL) = (revoked_at IS NULL)
    AND (status = 'granted' OR (access_ciphertext IS NULL AND refresh_ciphertext IS NULL))
  )
);

-- The api writes a consent and a disconnect; it never deletes, since the row records the last,
-- and never moves a row to another workspace or connection.
GRANT SELECT, INSERT ON connection_grants TO relay_api;
GRANT UPDATE (client_id, token_url, granted_version, granted_by, granted_at, status,
  revoked_reason, revoked_at, access_ciphertext, refresh_ciphertext, expires_at, refresh_at,
  lease_owner, lease_expires_at, updated_at)
  ON connection_grants TO relay_api;
-- Workers refresh tokens and mark a refused refresh token revoked; nothing else.
GRANT SELECT ON connection_grants TO relay_worker;
GRANT UPDATE (access_ciphertext, refresh_ciphertext, expires_at, refresh_at, lease_owner,
  lease_expires_at, status, revoked_reason, revoked_at, updated_at)
  ON connection_grants TO relay_worker;
ALTER TABLE connection_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY connection_grants_worker ON connection_grants FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
CREATE POLICY connection_grants_api ON connection_grants FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY connection_grants_api_workspace ON connection_grants AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
