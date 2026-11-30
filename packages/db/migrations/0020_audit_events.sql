-- Up Migration
-- Audit events (REQ-215, D-294). One append-only row per audited action, written inside the
-- action's own api transaction after its D-067 locks, so an action and its record commit or roll
-- back together. Nothing updates or deletes a row: the api and worker hold INSERT or SELECT only,
-- and retention drops whole monthly partitions through one owner function (relay_purge).
-- A worker sealer hashes finished transactions' rows into `audit_seals`, one chain per workspace,
-- with no lock shared by writers: a row's `tx_id` says which batch it belongs to.
SET lock_timeout = '5s';

CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  -- The writing transaction: the sealer takes every row whose transaction ended before its
  -- snapshot's xmin, so a batch is final however long a writer's transaction ran.
  tx_id xid8 NOT NULL DEFAULT pg_current_xact_id(),
  workspace_id text NOT NULL REFERENCES workspaces (id),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'api_key', 'demo_token', 'system')),
  actor_id text CHECK (char_length(actor_id) BETWEEN 1 AND 128),
  channel text NOT NULL CHECK (channel IN ('console', 'api', 'cli', 'scheduler', 'system')),
  area text NOT NULL CHECK (area IN (
    'auth', 'members', 'api_keys', 'workflows', 'secrets', 'webhooks', 'schedules', 'runs',
    'approvals', 'data', 'platform')),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z_]{0,63}$'),
  target_type text CHECK (target_type ~ '^[a-z][a-z_]{0,31}$'),
  target_id text CHECK (char_length(target_id) BETWEEN 1 AND 255),
  outcome text NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  -- Before and after, already redacted by the writer; never a secret, token or definition body.
  summary jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(summary) = 'object' AND octet_length(summary::text) <= 8192),
  request_id text CHECK (char_length(request_id) BETWEEN 1 AND 128),
  trace_id text CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  -- A user is named only by a user actor, a key only by a key actor.
  CHECK ((actor_type IN ('user', 'api_key')) = (actor_id IS NOT NULL)),
  PRIMARY KEY (occurred_at, id)
) PARTITION BY RANGE (occurred_at);

-- Catches a row no monthly partition covers yet, so an insert never fails for want of one. The
-- sealer creates partitions three months ahead, so this stays empty in practice.
CREATE TABLE audit_events_default PARTITION OF audit_events DEFAULT;

-- The audit API's list (REQ-215b): one workspace, newest first.
CREATE INDEX audit_events_workspace_idx ON audit_events (workspace_id, occurred_at DESC, id DESC);
-- The sealer's batch read.
CREATE INDEX audit_events_tx_idx ON audit_events (tx_id);

CREATE TABLE audit_seals (
  workspace_id text NOT NULL REFERENCES workspaces (id),
  seq bigint NOT NULL CHECK (seq >= 1),
  -- The batch is every row of this workspace with tx_from <= tx_id < tx_to.
  tx_from xid8 NOT NULL,
  tx_to xid8 NOT NULL,
  event_count integer NOT NULL CHECK (event_count >= 1),
  first_id bigint NOT NULL,
  last_id bigint NOT NULL,
  prev_hash bytea CHECK (octet_length(prev_hash) = 32),
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  sealed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, seq),
  CHECK (tx_from < tx_to),
  CHECK ((seq = 1) = (prev_hash IS NULL))
);
CREATE INDEX audit_seals_tx_to_idx ON audit_seals (tx_to);

-- Creates this month's partition and `months_ahead` more; an existing one is left alone, and a
-- month the default partition already holds rows for is skipped (it would fail to attach).
-- Months are UTC whatever the caller's TimeZone, so bounds made by any session line up.
CREATE FUNCTION relay_audit_ensure_partitions(months_ahead integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
  start_month date := date_trunc('month', now())::date;
  m date;
  created integer := 0;
  part text;
BEGIN
  -- Creating a partition locks the parent for a moment. A writer's long transaction must not
  -- make it queue, since every insert would then queue behind it: give up and retry next hour.
  PERFORM set_config('lock_timeout', '2s', true);
  IF months_ahead < 0 OR months_ahead > 24 THEN
    RAISE EXCEPTION 'months_ahead must be between 0 and 24';
  END IF;
  FOR i IN 0..months_ahead LOOP
    m := (start_month + make_interval(months => i))::date;
    part := format('audit_events_y%sm%s', to_char(m, 'YYYY'), to_char(m, 'MM'));
    CONTINUE WHEN to_regclass(part) IS NOT NULL;
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM audit_events_default
      WHERE occurred_at >= m AND occurred_at < (m + interval '1 month'));
    EXECUTE format(
      'CREATE TABLE %I PARTITION OF audit_events FOR VALUES FROM (%L) TO (%L)',
      part, m::timestamptz, (m + interval '1 month')::timestamptz);
    created := created + 1;
  END LOOP;
  RETURN created;
END
$$;

-- Retention (REQ-215): drops whole monthly partitions older than `keep_months` whose rows are
-- all sealed, so a drop never takes an unsealed row. Seals stay, so verification knows the range
-- was retired rather than altered. Returns the partitions dropped.
-- Every partition is checked before any is dropped, so the parent's lock, taken by the first
-- drop and held to commit, never waits on a scan; and the drop gives up after 2 s rather than
-- queue every audited insert behind it.
CREATE FUNCTION relay_audit_drop_partitions(keep_months integer)
RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
  cutoff timestamptz;
  sealed_to xid8;
  r record;
  unsealed boolean;
  doomed text[] := '{}';
  part text;
BEGIN
  IF keep_months < 1 THEN
    RAISE EXCEPTION 'keep_months must be at least 1';
  END IF;
  cutoff := date_trunc('month', now()) - make_interval(months => keep_months);
  SELECT coalesce(max(tx_to), '0'::xid8) INTO sealed_to FROM audit_seals;
  FOR r IN
    SELECT c.relname AS name
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'audit_events'::regclass AND c.relname ~ '^audit_events_y[0-9]{4}m[0-9]{2}$'
    ORDER BY c.relname
  LOOP
    -- The partition's upper bound is the first of the month after it.
    CONTINUE WHEN (to_date(substring(r.name from 15 for 4) || substring(r.name from 20 for 2), 'YYYYMM')
      + interval '1 month') > cutoff;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE tx_id >= %L)', r.name, sealed_to)
      INTO unsealed;
    CONTINUE WHEN unsealed;
    doomed := doomed || r.name;
  END LOOP;
  PERFORM set_config('lock_timeout', '2s', true);
  FOREACH part IN ARRAY doomed LOOP
    EXECUTE format('DROP TABLE %I', part);
    RETURN NEXT part;
  END LOOP;
END
$$;

SELECT relay_audit_ensure_partitions(3);

-- Privileges (REQ-218): the api appends and reads its workspace's rows; the worker reads every
-- row and appends seals; purge only runs retention. Nobody may UPDATE or DELETE either table.
-- INSERT names its columns, so id, occurred_at and tx_id always take their defaults: a row can't
-- claim a time or a transaction that would hide it from the sealer or from retention.
GRANT SELECT ON audit_events TO relay_api;
GRANT INSERT (workspace_id, actor_type, actor_id, channel, area, action, target_type, target_id,
  outcome, summary, request_id, trace_id) ON audit_events TO relay_api;
GRANT SELECT ON audit_seals TO relay_api;
GRANT SELECT ON audit_events TO relay_worker;
GRANT SELECT, INSERT ON audit_seals TO relay_worker;
REVOKE ALL ON FUNCTION relay_audit_ensure_partitions(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_audit_drop_partitions(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_audit_ensure_partitions(integer) TO relay_worker;
GRANT EXECUTE ON FUNCTION relay_audit_drop_partitions(integer) TO relay_purge;

-- Row-level security (REQ-219): the api sees and writes only its workspace's rows.
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_events_api ON audit_events FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY audit_events_api_workspace ON audit_events AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY audit_events_worker ON audit_events FOR SELECT TO relay_worker USING (true);

ALTER TABLE audit_seals ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_seals_api ON audit_seals FOR SELECT TO relay_api USING (true);
CREATE POLICY audit_seals_api_workspace ON audit_seals AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY audit_seals_worker ON audit_seals FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
