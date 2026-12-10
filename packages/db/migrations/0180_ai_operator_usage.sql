-- Up Migration
-- REQ-754 part two (D-2235, D-2236). Eval runs, knowledge-base embeddings and the api's NL compiler
-- spend the operator's key outside any run step, so ai_cost_ledger (keyed on a run's step) can't
-- hold them. In multi mode, when the org's plan grants the key, each such call is booked here and
-- counted into both ai_spend_micros and ai_operator_spend_micros. Single mode never writes a row.
SET lock_timeout = '5s';

CREATE TABLE ai_operator_usage (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id      text NOT NULL,
  origin            text NOT NULL CHECK (origin IN ('eval', 'embedding', 'compile')),
  -- The eval run, knowledge base or request the call was made for; a trace, not a key.
  ref               text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 200),
  model             text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
  prompt_tokens     integer NOT NULL CHECK (prompt_tokens >= 0),
  completion_tokens integer NOT NULL CHECK (completion_tokens >= 0),
  -- Null when neither the provider nor ai_prices priced it; the tokens stay for a later price.
  cost_micros       bigint CHECK (cost_micros >= 0),
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- The rollup reads one day at a time across orgs.
CREATE INDEX ai_operator_usage_time_idx ON ai_operator_usage (created_at);
-- One workspace's calls by time, as the ledger is read per workspace.
CREATE INDEX ai_operator_usage_workspace_time_idx ON ai_operator_usage (workspace_id, created_at);

-- Append-only, as the ledger is: both app roles insert, nothing updates or deletes a row.
GRANT INSERT ON ai_operator_usage TO relay_worker, relay_api;
ALTER TABLE ai_operator_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_operator_usage_worker ON ai_operator_usage FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
CREATE POLICY ai_operator_usage_api ON ai_operator_usage FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_operator_usage_api_workspace ON ai_operator_usage AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
-- The worker's rule from 0178: the workspace its transaction names, or '*' across workspaces.
CREATE POLICY ai_operator_usage_worker_workspace ON ai_operator_usage AS RESTRICTIVE
  FOR ALL TO relay_worker
  USING (workspace_id = current_setting('relay.workspace_id', true)
         OR current_setting('relay.workspace_id', true) = '*')
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true)
              OR current_setting('relay.workspace_id', true) = '*');

DO $$
BEGIN
  -- 0166's count with the operator's calls outside runs added to both AI meters, so
  -- ai_operator_spend_micros stays a part of ai_spend_micros.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_usage_count(p_day date)
      RETURNS TABLE (org_id text, meter text, value bigint)
      LANGUAGE sql STABLE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH b AS (
        SELECT p_day::timestamp AT TIME ZONE 'UTC' AS lo,
               (p_day + 1)::timestamp AT TIME ZONE 'UTC' AS hi
      ), spend AS (
        SELECT l.workspace_id, l.cost_micros, l.operator_key
          FROM ai_cost_ledger l, b
         WHERE l.created_at >= b.lo AND l.created_at < b.hi
        UNION ALL
        SELECT o.workspace_id, o.cost_micros, true
          FROM ai_operator_usage o, b
         WHERE o.created_at >= b.lo AND o.created_at < b.hi
      )
      SELECT w.org_id, 'runs'::text, count(*)::bigint
        FROM runs r JOIN workspaces w ON w.id = r.workspace_id, b
       WHERE r.created_at >= b.lo AND r.created_at < b.hi
       GROUP BY w.org_id
      UNION ALL
      SELECT w.org_id, 'steps', count(*)::bigint
        FROM steps s JOIN workspaces w ON w.id = s.workspace_id, b
       WHERE s.started_at >= b.lo AND s.started_at < b.hi
         -- A recovered run's copied prefix keeps the source's start time; it ran once (0044).
         AND s.carried_from_run_id IS NULL
       GROUP BY w.org_id
      UNION ALL
      -- Unpriced calls count as zero here; their rows keep the tokens for a later price.
      SELECT w.org_id, 'ai_spend_micros', coalesce(sum(s.cost_micros), 0)::bigint
        FROM spend s JOIN workspaces w ON w.id = s.workspace_id
       GROUP BY w.org_id
      UNION ALL
      SELECT w.org_id, 'ai_operator_spend_micros', coalesce(sum(s.cost_micros), 0)::bigint
        FROM spend s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.operator_key
       GROUP BY w.org_id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_usage_count(date) FROM PUBLIC;
