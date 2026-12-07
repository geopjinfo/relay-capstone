-- Up Migration
-- Node retry policies (REQ-584, D-1476). Versioned per workflow and node like approval policies
-- (0056): a run follows the newest version created no later than the run, so starting a run writes
-- nothing here. The bounds match the engine's NODE_RETRY_BOUNDS; the api checks them first.
SET lock_timeout = '5s';

-- A CHECK can't hold a subquery, so uniqueness of the codes goes through this function. It stays
-- executable by PUBLIC: every role that inserts a row evaluates the check, and it reads no table.
CREATE FUNCTION relay_text_array_unique(a text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT cardinality(a) = (SELECT count(DISTINCT c) FROM unnest(a) AS c) $$;

CREATE TABLE retry_policies (
  workspace_id text NOT NULL,
  workflow_id  text NOT NULL,
  node_id      text NOT NULL CHECK (char_length(node_id) BETWEEN 1 AND 100),
  version      integer NOT NULL CHECK (version >= 1),
  max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  base_ms      integer NOT NULL CHECK (base_ms BETWEEN 100 AND 60000),
  cap_ms       integer NOT NULL CHECK (cap_ms <= 900000),
  -- Only the codes whose class the failure decides; a permanent code can never be listed.
  retry_on     text[] NOT NULL CHECK (
    retry_on <@ ARRAY['connection_token_failed', 'secret_unavailable', 'upstream_http',
                      'upstream_network', 'upstream_timeout']::text[]
    AND relay_text_array_unique(retry_on)
  ),
  created_by   text NOT NULL,
  -- The write's own time, as in 0056, so a run inserted while the write was open is not
  -- later found under a version written after it started.
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, workflow_id, node_id, version),
  FOREIGN KEY (workflow_id, workspace_id) REFERENCES workflows (id, workspace_id) ON DELETE CASCADE,
  CHECK (cap_ms >= base_ms)
);

-- Append-only: a change is a new version, so a run's pinned version never moves.
GRANT SELECT, INSERT ON retry_policies TO relay_api;
-- Workers read the version a run follows in the result checkpoint of a failed attempt.
GRANT SELECT ON retry_policies TO relay_worker;

ALTER TABLE retry_policies ENABLE ROW LEVEL SECURITY;
CREATE POLICY retry_policies_worker ON retry_policies FOR SELECT TO relay_worker USING (true);
CREATE POLICY retry_policies_api ON retry_policies FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY retry_policies_api_workspace ON retry_policies AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
