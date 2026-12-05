-- Up Migration
-- Integrations imported from OpenAPI specs (REQ-493 part two, D-1293). An admin puts a spec under
-- a name; the api imports it outside any transaction and stores the result as the next version:
-- the shared component schemas once, then one row per operation with its full schemas for the
-- builder and its linear checks for run time (D-1292). Versions are append-only, so a step that
-- named a version can still read it after the next import.
SET lock_timeout = '5s';

CREATE TABLE integrations (
  workspace_id    text NOT NULL REFERENCES workspaces (id),
  name            text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  current_version integer NOT NULL CHECK (current_version >= 1),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integrations_pkey PRIMARY KEY (workspace_id, name)
);
-- integrations_current_fkey is added below, once integration_versions exists.

CREATE TABLE integration_versions (
  workspace_id    text NOT NULL,
  name            text NOT NULL,
  version         integer NOT NULL CHECK (version >= 1),
  openapi         text NOT NULL CHECK (char_length(openapi) <= 32),
  title           text NOT NULL CHECK (char_length(title) <= 1000),
  api_version     text NOT NULL CHECK (char_length(api_version) <= 1000),
  servers         text[] NOT NULL CHECK (array_position(servers, NULL) IS NULL),
  spec_sha256     text NOT NULL CHECK (spec_sha256 ~ '^[0-9a-f]{64}$'),
  operation_count integer NOT NULL CHECK (operation_count >= 0),
  skipped         jsonb NOT NULL CHECK (jsonb_typeof(skipped) = 'array'),
  warnings        jsonb NOT NULL CHECK (jsonb_typeof(warnings) = 'array'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_versions_pkey PRIMARY KEY (workspace_id, name, version),
  CONSTRAINT integration_versions_integration_fkey FOREIGN KEY (workspace_id, name)
    REFERENCES integrations (workspace_id, name)
);

-- The integration points at a version that exists. Deferred so the row and its first version go
-- in within one transaction.
ALTER TABLE integrations
  ADD CONSTRAINT integrations_current_fkey
    FOREIGN KEY (workspace_id, name, current_version)
    REFERENCES integration_versions (workspace_id, name, version)
    DEFERRABLE INITIALLY DEFERRED;

-- components.schemas as converted, one row each, so an operation read loads only the defs it uses.
CREATE TABLE integration_defs (
  workspace_id text NOT NULL,
  name         text NOT NULL,
  version      integer NOT NULL,
  def_name     text NOT NULL,
  schema       jsonb NOT NULL CHECK (jsonb_typeof(schema) IN ('object', 'boolean')),
  CONSTRAINT integration_defs_pkey PRIMARY KEY (workspace_id, name, version, def_name),
  CONSTRAINT integration_defs_version_fkey FOREIGN KEY (workspace_id, name, version)
    REFERENCES integration_versions (workspace_id, name, version)
);

CREATE TABLE integration_operations (
  workspace_id  text NOT NULL,
  name          text NOT NULL,
  version       integer NOT NULL,
  operation_id  text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9_]{1,120}$'),
  -- The importer's order, so a read lists operations the way the spec does.
  seq           integer NOT NULL CHECK (seq >= 0),
  method        text NOT NULL
                  CHECK (method IN ('get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace')),
  path          text NOT NULL,
  title         text NOT NULL,
  description   text,
  params_schema jsonb NOT NULL CHECK (jsonb_typeof(params_schema) = 'object'),
  output_schema jsonb NOT NULL CHECK (jsonb_typeof(output_schema) IN ('object', 'boolean')),
  params_check  jsonb NOT NULL CHECK (jsonb_typeof(params_check) = 'object'),
  output_check  jsonb NOT NULL CHECK (jsonb_typeof(output_check) = 'object'),
  def_names     text[] NOT NULL CHECK (array_position(def_names, NULL) IS NULL),
  CONSTRAINT integration_operations_pkey PRIMARY KEY (workspace_id, name, version, operation_id),
  CONSTRAINT integration_operations_seq_key UNIQUE (workspace_id, name, version, seq),
  CONSTRAINT integration_operations_version_fkey FOREIGN KEY (workspace_id, name, version)
    REFERENCES integration_versions (workspace_id, name, version)
);

-- The api adds versions and moves the pointer; a stored version is never rewritten and nothing is
-- deleted. The worker gets its read grant with the step type that runs an operation.
GRANT SELECT, INSERT ON integrations, integration_versions, integration_defs, integration_operations
  TO relay_api;
GRANT UPDATE (current_version, updated_at) ON integrations TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE integrations ENABLE ROW LEVEL SECURITY;
CREATE POLICY integrations_api ON integrations FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY integrations_api_workspace ON integrations AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE integration_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_versions_api ON integration_versions FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY integration_versions_api_workspace ON integration_versions AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE integration_defs ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_defs_api ON integration_defs FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY integration_defs_api_workspace ON integration_defs AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE integration_operations ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_operations_api ON integration_operations FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY integration_operations_api_workspace ON integration_operations AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
