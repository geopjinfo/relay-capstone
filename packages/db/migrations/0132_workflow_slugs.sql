-- Up Migration
-- REQ-705 part one. In multi mode the server picks a workflow's id and the definition's own id
-- becomes a slug, unique inside its workspace only, so tenants can't squat or probe each other's
-- names. Single mode keeps client ids, and the slug is the id. A trigger fills it for every
-- insert path (the api, seeds, tools) so none can leave it out.
SET lock_timeout = '5s';

ALTER TABLE workflows ADD COLUMN slug text;
-- Workflows are few (one row each, never per run), so one statement under the lock is fine.
UPDATE workflows SET slug = id WHERE slug IS NULL;
ALTER TABLE workflows ALTER COLUMN slug SET NOT NULL;
CREATE UNIQUE INDEX workflows_workspace_slug_key ON workflows (workspace_id, slug);

CREATE FUNCTION relay_workflow_slug_default() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.slug := COALESCE(NEW.slug, NEW.id);
  RETURN NEW;
END
$$;
CREATE TRIGGER workflows_slug_default BEFORE INSERT ON workflows
  FOR EACH ROW EXECUTE FUNCTION relay_workflow_slug_default();
