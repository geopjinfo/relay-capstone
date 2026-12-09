-- Up Migration
-- REQ-467 follow-up (#273, D-1934): a point-in-time restore rolls transaction ids and the event
-- identity back, so a later event can reuse the (xact_id, id) of one a webhook receiver already
-- took, and the same delivery ID would make the receiver drop it as a duplicate. A restore that
-- promotes moves the server to a new WAL timeline, so each event records the timeline it was
-- written on, and the delivery ID folds in any timeline after the first. Existing rows stay NULL
-- (read as the first timeline), so IDs already sent don't change; the default needs no rewrite.
SET lock_timeout = '5s';

ALTER TABLE run_events ADD COLUMN timeline integer;
ALTER TABLE run_events
  ALTER COLUMN timeline SET DEFAULT
    (('x' || left(pg_walfile_name(pg_current_wal_lsn()), 8))::bit(32)::integer);
ALTER TABLE run_events
  ADD CONSTRAINT run_events_timeline_positive CHECK (timeline >= 1) NOT VALID;
