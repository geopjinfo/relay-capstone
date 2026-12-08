-- Up Migration
-- Per-tenant secret bindings (REQ-384, D-1689). An API key may carry a tenant; a workflow's
-- bindings map the secret names its definition references to that tenant's own secrets; a run
-- the key starts records the tenant and the names it bound, beside the versions it pinned in
-- secret_pins. Names only, never a value. Nothing writes any of it with RELAY_SECRET_BINDINGS off.
SET lock_timeout = '5s';

-- The new table first, and runs last, so the busiest table's ACCESS EXCLUSIVE is held the least.
CREATE TABLE workflow_secret_bindings (
  workspace_id text NOT NULL,
  workflow_id  text NOT NULL,
  tenant       text NOT NULL CONSTRAINT workflow_secret_bindings_tenant_check
    CHECK (tenant ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  -- The name the definition references, and the secret this tenant's runs send in its place.
  name         text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  bound_to     text NOT NULL CHECK (bound_to ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, workflow_id, tenant, name),
  FOREIGN KEY (workflow_id, workspace_id) REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

-- A tenant's map is replaced by delete and insert; nothing updates a row in place.
GRANT SELECT, INSERT, DELETE ON workflow_secret_bindings TO relay_api;

ALTER TABLE workflow_secret_bindings ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_secret_bindings_api ON workflow_secret_bindings FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_secret_bindings_api_workspace ON workflow_secret_bindings AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- Nullable with no default: no rewrite. NOT VALID skips the scan; every existing row is NULL.
ALTER TABLE api_keys ADD COLUMN tenant text,
  ADD CONSTRAINT api_keys_tenant_check
    CHECK (tenant IS NULL OR tenant ~ '^[a-z0-9][a-z0-9_-]{0,63}$') NOT VALID;

-- {"tenant": "...", "aliases": {"NAME": "BOUND_NAME"}}, or NULL for every other run.
ALTER TABLE runs ADD COLUMN secret_binding jsonb,
  ADD CONSTRAINT runs_secret_binding_check
    CHECK (secret_binding IS NULL OR jsonb_typeof(secret_binding) = 'object') NOT VALID;
