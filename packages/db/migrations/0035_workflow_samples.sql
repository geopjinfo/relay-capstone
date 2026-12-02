-- Up Migration
-- Builder test data (REQ-334, ADR-0004, D-535): named trigger samples and per-step pinned outputs.
-- Test-only by construction: the worker and the hooks never read it, and nothing here is part
-- of a definition, a version or a run.
SET lock_timeout = '5s';

CREATE TABLE workflow_samples (
  workspace_id           text NOT NULL REFERENCES workspaces (id),
  workflow_id            text NOT NULL,
  id                     text NOT NULL CHECK (id ~ '^smp_[0-9A-Za-z]{1,40}$'),
  kind                   text NOT NULL CHECK (kind IN ('trigger', 'pin')),
  -- A pin belongs to one step; a trigger sample to none.
  node_id                text CHECK ((kind = 'pin') = (node_id IS NOT NULL)),
  name                   text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  data                   jsonb NOT NULL,
  -- Samples copy real inputs, so they count as personal data unless someone says otherwise.
  contains_personal_data boolean NOT NULL DEFAULT true,
  -- The run a sample was copied from, kept as a plain id: erasing the run must not need this row.
  source_run_id          text,
  created_by             text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  -- Own TTL, refreshed on every write; reads skip expired rows and writes delete them.
  expires_at             timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, workflow_id, id),
  CONSTRAINT workflow_samples_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

-- At most one pin per step.
CREATE UNIQUE INDEX workflow_samples_pin_key ON workflow_samples (workspace_id, workflow_id, node_id)
  WHERE kind = 'pin';

GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_samples TO relay_api;

ALTER TABLE workflow_samples ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_samples_api ON workflow_samples FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_samples_api_workspace ON workflow_samples AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
