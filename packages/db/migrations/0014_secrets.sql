-- Up Migration
-- The secrets store (REQ-223, D-310). Each workspace gets one data key, stored only wrapped by
-- the KEK (`kek_id` names which one), and each secret keeps every version, sealed under that
-- data key with AES-256-GCM. Values never leave these tables in plain text: the api writes and
-- revokes but never reads a value back, and the worker reads only to resolve a step (part two).
SET lock_timeout = '5s';

CREATE TABLE workspace_keys (
  workspace_id text PRIMARY KEY REFERENCES workspaces (id),
  kek_id       text NOT NULL CHECK (kek_id ~ '^[0-9a-f]{16}$'),
  wrapped_key  bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  rewrapped_at timestamptz
);

CREATE TABLE secrets (
  workspace_id text NOT NULL REFERENCES workspace_keys (workspace_id),
  name         text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  version      integer NOT NULL CHECK (version >= 1),
  ciphertext   bytea NOT NULL,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  CONSTRAINT secrets_pkey PRIMARY KEY (workspace_id, name, version),
  -- Only a revoke sets revoked_at, and a revoke always does.
  CONSTRAINT secrets_revoked_iff_status CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);

-- The api manages a workspace's secrets; it deletes nothing. The worker only reads, to resolve
-- a pinned version at step time. Purge never touches either table.
GRANT SELECT, INSERT, UPDATE ON workspace_keys TO relay_api;
-- A revoke is the only change to a stored version: the api can never rewrite a ciphertext.
GRANT SELECT, INSERT, UPDATE (status, revoked_at) ON secrets TO relay_api;
GRANT SELECT ON workspace_keys, secrets TO relay_worker;

-- Held to the api's workspace like every tenant table (REQ-219); the worker reads any workspace.
ALTER TABLE workspace_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_keys_api ON workspace_keys FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workspace_keys_api_workspace ON workspace_keys AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY workspace_keys_worker ON workspace_keys FOR SELECT TO relay_worker USING (true);

ALTER TABLE secrets ENABLE ROW LEVEL SECURITY;
CREATE POLICY secrets_api ON secrets FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY secrets_api_workspace ON secrets AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY secrets_worker ON secrets FOR SELECT TO relay_worker USING (true);
