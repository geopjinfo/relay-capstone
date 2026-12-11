-- Up Migration
-- REQ-419, D-2678. Most calls carry no step key or trace id, so the two search indexes keep only
-- rows that have one. Every search term is an equality or LIKE, which implies IS NOT NULL, so the
-- partial indexes serve the same searches. SQL migrations always run in a transaction here, so
-- this keeps 0008's fallback: on a large prism.requests, prebuild both partial indexes and drop the
-- full ones concurrently first (RUNBOOK "Indexes on a large table"); then nothing below locks it.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SET LOCAL quote_all_identifiers = off;

DO $$
BEGIN
  IF to_regclass('prism.requests_step_key_partial') IS NULL THEN
    CREATE INDEX IF NOT EXISTS requests_step_key_partial ON prism.requests
      (idempotency_key text_pattern_ops) WHERE idempotency_key IS NOT NULL;
  END IF;
  IF to_regclass('prism.requests_trace_partial') IS NULL THEN
    CREATE INDEX IF NOT EXISTS requests_trace_partial ON prism.requests (trace_id)
      WHERE trace_id IS NOT NULL;
  END IF;
END
$$;

DO $$
DECLARE bad_index text;
BEGIN
  SELECT expected.name INTO bad_index
  FROM (VALUES
    ('requests_step_key_partial',
      'CREATE INDEX requests_step_key_partial ON prism.requests USING btree '
      '(idempotency_key text_pattern_ops) WHERE (idempotency_key IS NOT NULL)'),
    ('requests_trace_partial',
      'CREATE INDEX requests_trace_partial ON prism.requests USING btree (trace_id) '
      'WHERE (trace_id IS NOT NULL)')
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

-- Only once the partial indexes check out; a prebuild run has dropped these already.
DROP INDEX IF EXISTS prism.requests_step_key, prism.requests_trace;
