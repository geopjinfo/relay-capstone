-- Up Migration
-- REQ-741, expand. The fair claim (REQ-742) picks work org by org, so each job carries its org.
-- A nullable column with no default is a catalog change only. A trigger sets it from the job's
-- workspace on every insert, and on any update that names workspace_id or org_id, ignoring what
-- the writer sent: a caller must not charge its jobs to another org. Heartbeats and fences never
-- name those columns, so they don't fire it. No writer changes; the trigger runs as the
-- migrating owner because the worker and api roles may not read every workspace. The checks go in
-- NOT VALID here and are validated in 0144, each step in its own short transaction.
SET lock_timeout = '5s';

ALTER TABLE jobs ADD COLUMN org_id text;

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_job_org_default() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      SELECT w.org_id INTO NEW.org_id FROM workspaces w WHERE w.id = NEW.workspace_id;
      RETURN NEW;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_job_org_default() FROM PUBLIC;
CREATE TRIGGER jobs_org_default BEFORE INSERT OR UPDATE OF workspace_id, org_id ON jobs
  FOR EACH ROW EXECUTE FUNCTION relay_job_org_default();

ALTER TABLE jobs ADD CONSTRAINT jobs_org_id_present CHECK (org_id IS NOT NULL) NOT VALID;
ALTER TABLE jobs ADD CONSTRAINT jobs_org_fk
  FOREIGN KEY (org_id) REFERENCES organizations (id) NOT VALID;
