-- Up Migration
-- Support access (REQ-781, D-2193, D-2194). An org owner or admin grants the platform operator
-- read-only access to the org until a time at most 7 days ahead, and can revoke it sooner. The
-- api writes grants inside the org's own workspaces under row-level security; the operator,
-- which belongs to no org, finds an org's active grant and workspaces only through the definer
-- function below, then reads each workspace as that workspace.
SET lock_timeout = '5s';

CREATE TABLE support_grants (
  id          text PRIMARY KEY CHECK (id ~ '^sgr_[A-Za-z0-9-]{1,64}$'),
  org_id      text NOT NULL REFERENCES organizations (id),
  granted_by  text NOT NULL CHECK (char_length(granted_by) BETWEEN 1 AND 128),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  revoked_by  text CHECK (char_length(revoked_by) BETWEEN 1 AND 128),
  -- The 7-day bound lives here too, so no code path can grant longer (D-2193).
  CONSTRAINT support_grants_window
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  CONSTRAINT support_grants_revoked CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX support_grants_org_expiry ON support_grants (org_id, expires_at);

-- Granted and revoked by the org's admins; nothing deletes a grant, so it stays as history.
-- INSERT names no created_at, so it always defaults to now() and the 7-day bound can't be dodged.
GRANT SELECT ON support_grants TO relay_api;
GRANT INSERT (id, org_id, granted_by, expires_at) ON support_grants TO relay_api;
GRANT UPDATE (revoked_at, revoked_by) ON support_grants TO relay_api;

-- A revoked grant is final: no role, the owner's included, restores or rewrites it.
CREATE FUNCTION relay_support_grants_revoked_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'a revoked support grant can not be changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER support_grants_revoked_final
  BEFORE UPDATE ON support_grants
  FOR EACH ROW EXECUTE FUNCTION relay_support_grants_revoked_final();
ALTER TABLE support_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY support_grants_api ON support_grants FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY support_grants_api_org ON support_grants AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- The org's active grant with the latest expiry and each of the org's workspace ids (a null
  -- workspace when it has none); no rows without an active grant. Ids only: the operator then
  -- reads each workspace with relay.workspace_id set, under the api role's policies.
  EXECUTE format($f$
    CREATE FUNCTION relay_support_access(p_org_id text)
      RETURNS TABLE (grant_id text, expires_at timestamptz, workspace_id text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT g.id, g.expires_at, w.id
        FROM (SELECT id, expires_at FROM support_grants
               WHERE org_id = p_org_id AND revoked_at IS NULL AND expires_at > now()
               ORDER BY expires_at DESC, id LIMIT 1) g
        LEFT JOIN workspaces w ON w.org_id = p_org_id
       ORDER BY w.id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_support_access(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_support_access(text) TO relay_api;
