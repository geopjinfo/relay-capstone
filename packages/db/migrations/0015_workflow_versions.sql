-- Up Migration
-- Immutable workflow versions (REQ-220, D-318). Every publish freezes the definition it checked
-- as a numbered row that is never changed again, and `workflows.published_version` names the one
-- that serves triggers. Runs record the version they started from. Under the graded profile an
-- edit still takes the workflow back to draft (D-024), which clears `published_version`; with
-- RELAY_LIVE_EDIT under production an edit changes only the draft in `workflows.definition`, and
-- the published version keeps serving until the next publish.
SET lock_timeout = '5s';

CREATE TABLE workflow_versions (
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  workflow_id   text NOT NULL,
  version       integer NOT NULL CHECK (version >= 1),
  definition    jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id, version),
  CONSTRAINT workflow_versions_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id)
);

-- A version is a record of what ran: no role, the owner included, may rewrite one.
CREATE FUNCTION workflow_versions_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'workflow_versions rows are immutable' USING ERRCODE = 'restrict_violation';
END
$$;
CREATE TRIGGER workflow_versions_no_update BEFORE UPDATE ON workflow_versions
  FOR EACH ROW EXECUTE FUNCTION workflow_versions_immutable();

-- Every workflow published before this migration becomes version 1 of itself.
INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition, created_at)
SELECT workspace_id, id, 1, definition, coalesce(published_at, now())
FROM workflows WHERE status = 'published';

ALTER TABLE workflows ADD COLUMN published_version integer;
UPDATE workflows SET published_version = 1 WHERE status = 'published';
-- Deferred, so a seed can insert the workflow pointing at version 1 and then the version itself
-- (the version's own reference to the workflow is immediate, so the workflow row comes first).
ALTER TABLE workflows ADD CONSTRAINT workflows_published_version_fkey
  FOREIGN KEY (workspace_id, id, published_version)
  REFERENCES workflow_versions (workspace_id, workflow_id, version) DEFERRABLE INITIALLY DEFERRED;
-- Published means some version serves; a draft that was never published, or one taken back to
-- draft under graded, has none.
ALTER TABLE workflows ADD CONSTRAINT workflows_published_has_version
  CHECK ((status = 'published') = (published_version IS NOT NULL));

-- Runs from before this migration keep NULL: they hold their own snapshot either way (REQ-004).
-- NOT VALID and left so: every existing row is NULL, which the reference never checks, and new rows
-- are checked. Validating here would scan all of runs under ADD COLUMN's exclusive lock.
ALTER TABLE runs ADD COLUMN workflow_version integer;
ALTER TABLE runs ADD CONSTRAINT runs_workflow_version_fkey
  FOREIGN KEY (workspace_id, workflow_id, workflow_version)
  REFERENCES workflow_versions (workspace_id, workflow_id, version) NOT VALID;

-- The api inserts versions on publish and reads them on trigger; nothing deletes one.
GRANT SELECT, INSERT ON workflow_versions TO relay_api;

ALTER TABLE workflow_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_versions_api ON workflow_versions FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_versions_api_workspace ON workflow_versions
  AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
