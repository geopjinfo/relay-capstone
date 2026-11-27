-- Up Migration
-- Initial schema (SAD section 7). Forward-only; expand and contract after this one.
SET lock_timeout = '5s';

CREATE TABLE workflows (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  description   text,
  status        text NOT NULL CHECK (status IN ('draft', 'published')),
  -- Stored verbatim, trigger.secret included; every read path redacts it (SAD 11).
  definition    jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz
);

CREATE TABLE runs (
  id                   text PRIMARY KEY CHECK (id ~ '^run_'),
  workflow_id          text NOT NULL REFERENCES workflows (id),
  -- The run executes only this copy (REQ-004).
  definition_snapshot  jsonb NOT NULL,
  status               text NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'running', 'waiting_approval',
                                         'succeeded', 'failed', 'cancelled')),
  trigger_type         text NOT NULL CHECK (trigger_type IN ('manual', 'webhook')),
  input                jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_node_id      text,
  steps_executed       integer NOT NULL DEFAULT 0 CHECK (steps_executed >= 0),
  ai_tokens_used       integer NOT NULL DEFAULT 0 CHECK (ai_tokens_used >= 0),
  error                jsonb,
  cancel_requested_at  timestamptz,
  reclaim_count        integer NOT NULL DEFAULT 0 CHECK (reclaim_count >= 0),
  trace_id             text,
  trace_parent         text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  started_at           timestamptz,
  finished_at          timestamptz,
  -- A run is finished exactly when it is in a terminal status.
  CONSTRAINT runs_finished_iff_terminal CHECK (
    (status IN ('succeeded', 'failed', 'cancelled')) = (finished_at IS NOT NULL)
  )
);
CREATE INDEX runs_workflow_created_idx ON runs (workflow_id, created_at DESC);
CREATE INDEX runs_status_idx ON runs (status);

CREATE TABLE steps (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id           text NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  step_seq         integer NOT NULL CHECK (step_seq >= 1),
  node_id          text NOT NULL,
  node_type        text NOT NULL,
  status           text NOT NULL
                   CHECK (status IN ('dispatching', 'retry_wait', 'waiting',
                                     'succeeded', 'failed', 'cancelled')),
  attempt          integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  next_attempt_at  timestamptz,
  resolved_input   jsonb,
  output           jsonb,
  error            jsonb,
  attempts         jsonb,
  tokens_prompt    integer CHECK (tokens_prompt >= 0),
  tokens_completion integer CHECK (tokens_completion >= 0),
  idempotency_key  text UNIQUE,
  resume_at        timestamptz,
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  duration_ms      integer CHECK (duration_ms >= 0),
  -- A resume reuses the open row, so a step_seq is written once (REQ-008).
  CONSTRAINT steps_run_seq_key UNIQUE (run_id, step_seq),
  -- D-004: the key is {run_id}:{step_seq}, never the attempt.
  CONSTRAINT steps_key_is_run_and_seq CHECK (
    idempotency_key IS NULL OR idempotency_key = run_id || ':' || step_seq::text
  ),
  CONSTRAINT steps_retry_wait_has_time CHECK (status <> 'retry_wait' OR next_attempt_at IS NOT NULL),
  CONSTRAINT steps_dispatching_has_key CHECK (status <> 'dispatching' OR idempotency_key IS NOT NULL)
);
-- At most one open row per run; resume relies on finding exactly that one (SAD 8).
CREATE UNIQUE INDEX steps_one_open_per_run ON steps (run_id)
  WHERE status IN ('dispatching', 'retry_wait', 'waiting');

CREATE TABLE approvals (
  id          text PRIMARY KEY CHECK (id ~ '^apr_'),
  run_id      text NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  node_id     text NOT NULL,
  -- The gate step; the gate binding reads the latest one before a sensitive step (D-021).
  step_seq    integer NOT NULL,
  message     text NOT NULL,
  status      text NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'approved', 'rejected', 'closed')),
  decided_by  text,
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT approvals_run_seq_key UNIQUE (run_id, step_seq),
  CONSTRAINT approvals_gate_step_fk FOREIGN KEY (run_id, step_seq)
    REFERENCES steps (run_id, step_seq) ON DELETE CASCADE,
  -- Only a human decision sets both fields, and nothing else does (D-020).
  CONSTRAINT approvals_decided_iff_decision CHECK (
    (status IN ('approved', 'rejected')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL)
    AND (decided_by IS NULL) = (decided_at IS NULL)
  )
);
CREATE INDEX approvals_pending_idx ON approvals (created_at) WHERE status = 'pending';

-- The queue: one row per run for the life of the run (D-002, D-003).
CREATE TABLE jobs (
  run_id            text PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  state             text NOT NULL CHECK (state IN ('ready', 'leased', 'parked', 'done')),
  run_at            timestamptz NOT NULL DEFAULT now(),
  lease_owner       text,
  -- Always computed with the database clock.
  lease_expires_at  timestamptz,
  -- Fencing token: +1 on every claim and on every api write that ends a lease's claim.
  lease_version     bigint NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
  claims            integer NOT NULL DEFAULT 0 CHECK (claims >= 0),
  last_error        text,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT jobs_lease_iff_leased CHECK (
    (state = 'leased') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
    AND (lease_owner IS NULL) = (lease_expires_at IS NULL)
  )
);
CREATE INDEX jobs_ready_run_at_idx ON jobs (run_at) WHERE state = 'ready';
CREATE INDEX jobs_leased_expiry_idx ON jobs (lease_expires_at) WHERE state = 'leased';
