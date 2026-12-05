-- Up Migration
-- REQ-448, D-900. The workspace setting remains the tenant boundary.
SET lock_timeout = '5s';

-- Take workflows first: an api insert holding it waits on the workspaces lock below otherwise.
LOCK TABLE workflows IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspaces_api ON workspaces FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY workspaces_api_workspace ON workspaces AS RESTRICTIVE FOR ALL TO relay_api
  USING (id = current_setting('relay.workspace_id', true))
  WITH CHECK (id = current_setting('relay.workspace_id', true));

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY organizations_api ON organizations FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY organizations_api_workspace ON organizations AS RESTRICTIVE FOR ALL TO relay_api
  USING (id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

ALTER TABLE org_memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_memberships_api ON org_memberships FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY org_memberships_api_workspace ON org_memberships AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

ALTER TABLE projects ADD COLUMN is_default boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX projects_default_workspace_key ON projects (workspace_id) WHERE is_default;
CREATE POLICY projects_api_delete_non_default ON projects AS RESTRICTIVE FOR DELETE TO relay_api
  USING (NOT is_default);

GRANT UPDATE (name) ON organizations, workspaces, projects TO relay_api;
GRANT INSERT (id, workspace_id, name) ON projects TO relay_api;
GRANT DELETE ON projects TO relay_api;

-- Use the schema that owns the tables, including in isolated migration schemas.
DO $migration$
BEGIN
  EXECUTE format($ddl$
    CREATE FUNCTION relay_workspace_default_project() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, %I, pg_temp AS $body$
    BEGIN
      INSERT INTO projects (id, workspace_id, name, is_default)
      VALUES ('prj_' || gen_random_uuid(), NEW.id, 'Default project', true);
      RETURN NEW;
    END;
    $body$
  $ddl$, current_schema());

  EXECUTE format($ddl$
    CREATE FUNCTION relay_workflow_default_project() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, %I, pg_temp AS $body$
    BEGIN
      IF NEW.project_id IS NULL THEN
        -- A project hidden by RLS leaves a null for the workflow's own policy to reject.
        SELECT id INTO NEW.project_id FROM projects
        WHERE workspace_id = NEW.workspace_id AND is_default;
      END IF;
      RETURN NEW;
    END;
    $body$
  $ddl$, current_schema());
END;
$migration$;

-- Install the workspace trigger before seeding so every subsequent workspace gets its own project.
CREATE TRIGGER workspace_default_project AFTER INSERT ON workspaces
  FOR EACH ROW EXECUTE FUNCTION relay_workspace_default_project();

INSERT INTO projects (id, workspace_id, name, is_default)
SELECT 'prj_' || gen_random_uuid(), id, 'Default project', true FROM workspaces;

CREATE TRIGGER workflow_default_project BEFORE INSERT OR UPDATE OF project_id ON workflows
  FOR EACH ROW EXECUTE FUNCTION relay_workflow_default_project();
