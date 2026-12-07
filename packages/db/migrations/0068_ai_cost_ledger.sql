-- Up Migration
-- AI cost ledger (REQ-281, D-1349). ai_prices is a versioned price table: a price never changes,
-- a new one is a new row with a later effective_from, so a cost can always be traced to the row
-- that set it. ai_cost_ledger keeps one row per model call an AI step made, written by the worker
-- in the step's result checkpoint. It has no foreign key to runs on purpose: spend stays on the
-- books after retention deletes the run.
SET lock_timeout = '5s';

CREATE TABLE ai_prices (
  id                        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  model                     text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
  effective_from            timestamptz NOT NULL,
  -- Micro-dollars per million tokens, the unit Prism-lite already prices in.
  input_per_million_micros  bigint NOT NULL CHECK (input_per_million_micros >= 0),
  output_per_million_micros bigint NOT NULL CHECK (output_per_million_micros >= 0),
  source                    text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 500),
  CONSTRAINT ai_prices_model_effective_key UNIQUE (model, effective_from)
);

-- D-590's published price for the pinned model, under both of its ids. The mock model costs
-- nothing, and saying so keeps offline runs on the books as priced at zero, not unpriced.
INSERT INTO ai_prices
  (model, effective_from, input_per_million_micros, output_per_million_micros, source)
VALUES
  ('gpt-6-luna', '2026-09-22T00:00:00Z', 100000, 500000, 'OpenAI model page, checked 2026-12-01 (D-590)'),
  ('openai/gpt-6-luna', '2026-09-22T00:00:00Z', 100000, 500000, 'OpenAI model page, checked 2026-12-01 (D-590)'),
  ('alpha-small', '2026-01-01T00:00:00Z', 0, 0, 'local mock model, no charge');

CREATE TABLE ai_cost_ledger (
  workspace_id      text NOT NULL,
  workflow_id       text NOT NULL,
  run_id            text NOT NULL CHECK (run_id ~ '^run_'),
  step_seq          integer NOT NULL CHECK (step_seq >= 1),
  attempt           integer NOT NULL CHECK (attempt >= 1),
  -- 1 for the first call, 2 for the repair call (REQ-074).
  call_no           integer NOT NULL CHECK (call_no >= 1),
  node_id           text NOT NULL,
  model_requested   text NOT NULL CHECK (char_length(model_requested) BETWEEN 1 AND 200),
  model_returned    text NOT NULL CHECK (char_length(model_returned) BETWEEN 1 AND 200),
  prompt_tokens     integer NOT NULL CHECK (prompt_tokens >= 0),
  completion_tokens integer NOT NULL CHECK (completion_tokens >= 0),
  cost_micros       bigint CHECK (cost_micros >= 0),
  cost_source       text NOT NULL CHECK (cost_source IN ('provider', 'price_table', 'unpriced')),
  price_id          bigint REFERENCES ai_prices (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_cost_ledger_pkey PRIMARY KEY (run_id, step_seq, attempt, call_no),
  CONSTRAINT ai_cost_ledger_source_shape CHECK (
    CASE cost_source
      WHEN 'provider' THEN cost_micros IS NOT NULL AND price_id IS NULL
      WHEN 'price_table' THEN cost_micros IS NOT NULL AND price_id IS NOT NULL
      ELSE cost_micros IS NULL AND price_id IS NULL
    END
  )
);

-- Spend is read by workspace and time, then narrowed to a workflow or a run.
CREATE INDEX ai_cost_ledger_workspace_time_idx ON ai_cost_ledger (workspace_id, created_at);
CREATE INDEX ai_cost_ledger_workflow_time_idx
  ON ai_cost_ledger (workspace_id, workflow_id, created_at);

-- Prices are written by the owner (a migration or an operator), never by the app roles.
GRANT SELECT ON ai_prices TO relay_api, relay_worker;
-- The ledger is append-only: workers insert, nothing updates or deletes a row.
GRANT SELECT, INSERT ON ai_cost_ledger TO relay_worker;
GRANT SELECT ON ai_cost_ledger TO relay_api;
ALTER TABLE ai_cost_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_cost_ledger_worker ON ai_cost_ledger FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
CREATE POLICY ai_cost_ledger_api ON ai_cost_ledger FOR SELECT TO relay_api USING (true);
CREATE POLICY ai_cost_ledger_api_workspace ON ai_cost_ledger AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
