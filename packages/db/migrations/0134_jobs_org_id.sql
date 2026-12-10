-- Up Migration
-- REQ-741, expand. The fair claim (REQ-742) picks work org by org, so each job carries its org.
-- A nullable column with no default is a catalog change only. A trigger fills it on insert from
-- the job's workspace, so the api and every tool that enqueues need no change; it runs as the
-- migrating owner because the worker and api roles may not read every workspace. The checks go in
-- NOT VALID here and are validated in 0135, each step in its own short transaction.
SET lock_timeout = '5s';

ALTER TABLE jobs ADD COLUMN org_id text;

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_job_org_default() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF NEW.org_id IS NULL THEN
        SELECT w.org_id INTO NEW.org_id FROM workspaces w WHERE w.id = NEW.workspace_id;
      END IF;
      RETURN NEW;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_job_org_default() FROM PUBLIC;
CREATE TRIGGER jobs_org_default BEFORE INSERT ON jobs
  FOR EACH ROW EXECUTE FUNCTION relay_job_org_default();

ALTER TABLE jobs ADD CONSTRAINT jobs_org_id_present CHECK (org_id IS NOT NULL) NOT VALID;
ALTER TABLE jobs ADD CONSTRAINT jobs_org_fk
  FOREIGN KEY (org_id) REFERENCES organizations (id) NOT VALID;
