-- Up Migration
SET LOCAL lock_timeout = '5s';

-- A workspace's named routes over its own provider connections (REQ-415). Every edit is a new
-- version; nothing is updated or deleted, so a run that pinned a version can always read it.
CREATE TABLE prism.workspace_routes (
  workspace_id text NOT NULL,
  alias text NOT NULL CHECK (alias ~ '^[a-z][a-z0-9-]{0,39}$'),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 1000),
  chain jsonb NOT NULL CHECK (jsonb_typeof(chain) = 'array' AND jsonb_array_length(chain) <= 8),
  retired boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A retired version carries no steps, and only a retired one may be empty.
  CHECK (retired = (jsonb_array_length(chain) = 0)),
  PRIMARY KEY (workspace_id, alias, version)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT SELECT, INSERT ON prism.workspace_routes TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it SELECT, INSERT on prism.workspace_routes after it is provisioned';
  END IF;
END
$$;

