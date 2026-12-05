-- Up Migration
-- Connections (REQ-460, D-1270). A connection is a typed credential a step uses by name. Each
-- version keeps its plain settings and the origins an admin allowed; its credentials are sealed
-- under the workspace data key (REQ-223), or borrowed from an earlier version of the same type
-- when an admin changes only settings or origins. Nothing is deleted: a version a run pinned
-- must still open.
SET lock_timeout = '5s';

CREATE TABLE connections (
  workspace_id    text NOT NULL REFERENCES workspace_keys (workspace_id),
  name            text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  type            text NOT NULL CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac')),
  status          text NOT NULL DEFAULT 'unchecked'
                    CHECK (status IN ('unchecked', 'ok', 'failing', 'disabled')),
  current_version integer NOT NULL CHECK (current_version >= 1),
  last_checked_at timestamptz,
  last_error      text CHECK (char_length(last_error) <= 500),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT connections_pkey PRIMARY KEY (workspace_id, name)
);

CREATE TABLE connection_versions (
  workspace_id    text NOT NULL,
  name            text NOT NULL,
  version         integer NOT NULL CHECK (version >= 1),
  type            text NOT NULL CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac')),
  config          jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  allowed_origins text[] NOT NULL
                    CHECK (cardinality(allowed_origins) BETWEEN 1 AND 20
                      AND array_position(allowed_origins, NULL) IS NULL),
  secrets_from    integer NOT NULL,
  ciphertext      bytea,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT connection_versions_pkey PRIMARY KEY (workspace_id, name, version),
  CONSTRAINT connection_versions_connection_fkey FOREIGN KEY (workspace_id, name)
    REFERENCES connections (workspace_id, name),
  -- The target of the borrow below: a version and its type.
  CONSTRAINT connection_versions_typed_key UNIQUE (workspace_id, name, version, type),
  -- A version holds sealed credentials exactly when it uses its own.
  CONSTRAINT connection_versions_sealed_iff_own
    CHECK ((ciphertext IS NOT NULL) = (secrets_from = version)),
  CONSTRAINT connection_versions_secrets_earlier CHECK (secrets_from <= version),
  -- Borrowed credentials come from a version of the same type, so a bearer token never ends up
  -- read as a basic password.
  CONSTRAINT connection_versions_secrets_from_fkey FOREIGN KEY (workspace_id, name, secrets_from, type)
    REFERENCES connection_versions (workspace_id, name, version, type)
);

-- The api adds versions and moves a connection's pointer and state; a stored version is never
-- rewritten and nothing is deleted. The worker gets its read grant with step-time resolution.
GRANT SELECT, INSERT ON connections, connection_versions TO relay_api;
GRANT UPDATE (type, status, current_version, last_checked_at, last_error, updated_at)
  ON connections TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY connections_api ON connections FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY connections_api_workspace ON connections AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE connection_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY connection_versions_api ON connection_versions FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY connection_versions_api_workspace ON connection_versions AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
