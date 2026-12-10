-- Up Migration
-- REQ-767. Each audit event carries its org, so an org admin can read and export the org's audit
-- across its workspaces. A trigger sets org_id from the row's workspace on insert, ignoring what
-- the writer sent, so no writer changes and none can file an event under another org. It runs as
-- the migrating owner because the api and worker roles may not read every workspace. Nothing
-- updates audit rows, so there's no update path to cover. The seal hash (REQ-215) doesn't cover
-- org_id: it's a function of workspace_id, which the hash does cover, so old seals still verify.
SET lock_timeout = '5s';

ALTER TABLE audit_events ADD COLUMN org_id text;

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_audit_org_default() RETURNS trigger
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
REVOKE ALL ON FUNCTION relay_audit_org_default() FROM PUBLIC;
CREATE TRIGGER audit_events_org_default BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION relay_audit_org_default();

-- Rows written before this file. Writers only insert, so the row locks this takes block no one.
-- On a large install run it in batches first (RUNBOOK "Backfills on a large table"); this then
-- finds nothing left to fill.
UPDATE audit_events e SET org_id = w.org_id
  FROM workspaces w
 WHERE e.org_id IS NULL AND w.id = e.workspace_id;

ALTER TABLE audit_events ADD CONSTRAINT audit_events_org_id_present
  CHECK (org_id IS NOT NULL) NOT VALID;
ALTER TABLE audit_events VALIDATE CONSTRAINT audit_events_org_id_present;

-- The org read and export: one org, newest first.
CREATE INDEX audit_events_org_idx ON audit_events (org_id, occurred_at DESC, id DESC);

-- The api stays held to its workspace for every ordinary read (REQ-703 org rule too); the org
-- read below goes through a definer function instead of a looser policy.
CREATE POLICY audit_events_api_org ON audit_events AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

-- One page of the org's audit, newest first, for the org of the transaction's workspace and no
-- other: the caller can't name an org. Who may call it (an org owner or admin) is the api's
-- check, as with every other audit read. Filters come as one jsonb object with the same keys as
-- the workspace list's query, and narrow before the limit. `sealed` is worked out here because
-- the api may read only its own workspace's seals.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_org_audit_page(
      p_filter jsonb, p_before_at timestamptz, p_before_id bigint, p_limit integer)
    RETURNS TABLE (
      id bigint, occurred_at timestamptz, workspace_id text, actor_type text, actor_id text,
      channel text, area text, action text, target_type text, target_id text, outcome text,
      summary jsonb, request_id text, trace_id text, sealed boolean)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
    BEGIN
      IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10001 THEN
        RAISE EXCEPTION 'limit must be between 1 and 10001' USING ERRCODE = '22023';
      END IF;
      IF (p_before_at IS NULL) <> (p_before_id IS NULL) THEN
        RAISE EXCEPTION 'a cursor needs both its time and its id' USING ERRCODE = '22023';
      END IF;
      IF p_filter IS NULL OR jsonb_typeof(p_filter) <> 'object' OR EXISTS (
        SELECT 1 FROM jsonb_each(p_filter) f
         WHERE f.key NOT IN ('from', 'to', 'workspace_id', 'actor_type', 'actor_id', 'channel',
                             'area', 'action', 'target_type', 'target_id', 'outcome')
            OR jsonb_typeof(f.value) <> 'string') THEN
        RAISE EXCEPTION 'filter must be an object of known string keys' USING ERRCODE = '22023';
      END IF;
      SELECT w.org_id INTO v_org FROM workspaces w
       WHERE w.id = current_setting('relay.workspace_id', true);
      IF v_org IS NULL THEN
        RAISE EXCEPTION 'no workspace on this transaction' USING ERRCODE = '42501';
      END IF;
      RETURN QUERY
        SELECT e.id, e.occurred_at, e.workspace_id, e.actor_type, e.actor_id, e.channel, e.area,
               e.action, e.target_type, e.target_id, e.outcome, e.summary, e.request_id,
               e.trace_id,
               coalesce(e.tx_id < (SELECT max(s.tx_to) FROM audit_seals s
                                    WHERE s.workspace_id = e.workspace_id), false)
          FROM audit_events e
         WHERE e.org_id = v_org
           AND (p_filter->>'from' IS NULL OR e.occurred_at >= (p_filter->>'from')::timestamptz)
           AND (p_filter->>'to' IS NULL OR e.occurred_at < (p_filter->>'to')::timestamptz)
           AND (p_filter->>'workspace_id' IS NULL OR e.workspace_id = p_filter->>'workspace_id')
           AND (p_filter->>'actor_type' IS NULL OR e.actor_type = p_filter->>'actor_type')
           AND (p_filter->>'actor_id' IS NULL OR e.actor_id = p_filter->>'actor_id')
           AND (p_filter->>'channel' IS NULL OR e.channel = p_filter->>'channel')
           AND (p_filter->>'area' IS NULL OR e.area = p_filter->>'area')
           AND (p_filter->>'action' IS NULL OR e.action = p_filter->>'action')
           AND (p_filter->>'target_type' IS NULL OR e.target_type = p_filter->>'target_type')
           AND (p_filter->>'target_id' IS NULL OR e.target_id = p_filter->>'target_id')
           AND (p_filter->>'outcome' IS NULL OR e.outcome = p_filter->>'outcome')
           AND (p_before_at IS NULL OR (e.occurred_at, e.id) < (p_before_at, p_before_id))
         ORDER BY e.occurred_at DESC, e.id DESC
         LIMIT p_limit;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_audit_page(jsonb, timestamptz, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_audit_page(jsonb, timestamptz, bigint, integer) TO relay_api;
