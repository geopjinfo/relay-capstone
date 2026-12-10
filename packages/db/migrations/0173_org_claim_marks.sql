-- Up Migration
-- REQ-742. The fair claim orders orgs by how recently a worker served them, so with one worker
-- and two busy orgs the claims alternate instead of draining the older backlog first. One row per
-- org, made with the org, so the claim only ever updates a committed row and can skip it when
-- another worker holds it; an insert there would wait on the other worker's uncommitted one.
-- Written only by the worker's fair claim, after the job and run locks (jobs, runs, marks).
SET lock_timeout = '5s';

CREATE TABLE org_claim_marks (
  org_id text PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  served_at timestamptz NOT NULL DEFAULT '-infinity'
);
GRANT SELECT, UPDATE (served_at) ON org_claim_marks TO relay_worker;

-- An org table under REQ-703: RLS on, the worker reading and stamping every org's row as it
-- claims across orgs, and the api held to its org. The api has no grant today; a later one also
-- needs a permissive api policy and is then held to its org.
ALTER TABLE org_claim_marks ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_claim_marks_worker ON org_claim_marks FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
CREATE POLICY org_claim_marks_api_org ON org_claim_marks AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

-- The api creates orgs and holds no grant here, so the trigger runs as the owner.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_org_claim_mark() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      INSERT INTO org_claim_marks (org_id) VALUES (NEW.id) ON CONFLICT (org_id) DO NOTHING;
      RETURN NULL;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_claim_mark() FROM PUBLIC;
CREATE TRIGGER organizations_claim_mark AFTER INSERT ON organizations
  FOR EACH ROW EXECUTE FUNCTION relay_org_claim_mark();

-- After the trigger, so an org created while this runs gets its row one way or the other.
INSERT INTO org_claim_marks (org_id) SELECT id FROM organizations ON CONFLICT (org_id) DO NOTHING;
