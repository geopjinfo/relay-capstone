-- Up Migration
-- REQ-419. The admin search finds a step's calls by its {run_id}:{step_seq} key (equality, or a
-- run's prefix with LIKE, which needs text_pattern_ops) and a run's calls by trace id. Time and
-- newest-first paging use requests_retention (created_at, id).
SET lock_timeout = '5s';

-- On a large table, prebuild both concurrently outside the runner (RUNBOOK "Indexes on a large
-- table"); a prebuilt index skips the DDL and its Share lock, and the check below verifies it.
DO $$
BEGIN
  IF to_regclass('prism.requests_step_key') IS NULL THEN
    CREATE INDEX IF NOT EXISTS requests_step_key ON prism.requests (idempotency_key text_pattern_ops);
  END IF;
  IF to_regclass('prism.requests_trace') IS NULL THEN
    CREATE INDEX IF NOT EXISTS requests_trace ON prism.requests (trace_id);
  END IF;
END
$$;

SET LOCAL search_path = pg_catalog;
SET LOCAL quote_all_identifiers = off;
DO $$
DECLARE bad_index text;
BEGIN
  SELECT expected.name INTO bad_index
  FROM (VALUES
    ('requests_step_key',
      'CREATE INDEX requests_step_key ON prism.requests USING btree (idempotency_key text_pattern_ops)'),
    ('requests_trace', 'CREATE INDEX requests_trace ON prism.requests USING btree (trace_id)')
  ) AS expected(name, definition)
  LEFT JOIN pg_index i ON i.indexrelid = to_regclass('prism.' || expected.name)
  WHERE i.indisvalid IS DISTINCT FROM true
    OR pg_get_indexdef(i.indexrelid) IS DISTINCT FROM expected.definition
  LIMIT 1;

  IF bad_index IS NOT NULL THEN
    RAISE EXCEPTION 'Prism index % is missing, invalid or has an unexpected definition (RUNBOOK "Indexes on a large table")', bad_index;
  END IF;
END
$$;
