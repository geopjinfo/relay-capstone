-- Up Migration
-- REQ-767, contract. Fill org_id on audit rows written before 0161, then validate. Writers only
-- insert and the sealer only reads, so the row locks the UPDATE holds until commit block no
-- one; it does keep a retention purge waiting. VALIDATE takes SHARE UPDATE EXCLUSIVE, so
-- writes go on while it scans. Without a prebuilt index, the CREATE INDEX below takes a SHARE
-- lock on every partition until commit and every audited action waits: follow RUNBOOK
-- "Backfills on a large table" and "Indexes on a large table".
SET lock_timeout = '5s';

UPDATE audit_events e SET org_id = w.org_id
  FROM workspaces w
 WHERE e.org_id IS NULL AND w.id = e.workspace_id;

ALTER TABLE audit_events VALIDATE CONSTRAINT audit_events_org_id_present;

-- The org read and export: one org, newest first. IF NOT EXISTS skips a prebuilt one.
CREATE INDEX IF NOT EXISTS audit_events_org_idx ON audit_events (org_id, occurred_at DESC, id DESC);
-- A prebuild left half done (a partition not yet attached) leaves the parent index invalid,
-- which IF NOT EXISTS would skip: refuse to finish until it is valid and the expected shape.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('audit_events_org_idx')
      AND i.indrelid = to_regclass('audit_events')
      AND i.indisvalid
      AND NOT i.indisunique
      AND pg_get_indexdef(i.indexrelid) LIKE '%ON ONLY %audit_events USING btree (org_id, occurred_at DESC, id DESC)'
  ) THEN
    RAISE EXCEPTION 'audit_events_org_idx is missing, invalid or not the expected definition; finish attaching every partition''s index or drop it and rebuild it (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;

-- With every row filled, the api is held to its org as well as its workspace (REQ-703). Not in
-- 0161: a restrictive policy there would hide every unfilled row from the api's audit list and
-- make verify report the sealed batches as broken until the backfill finished.
CREATE POLICY audit_events_api_org ON audit_events AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));
