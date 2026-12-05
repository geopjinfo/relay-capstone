-- Up Migration
-- REQ-284: a wait_event step's waitpoint, built like an approval (D-1190). The worker inserts the
-- pending row in the checkpoint that parks the step, bound to (run_id, node_id, step_seq). Only an
-- event delivery moves it to received; only the worker, past its deadline, moves it to timed_out;
-- cancel moves it to closed. Every move is a conditional UPDATE from pending, so one writer wins.
SET lock_timeout = '5s';

CREATE TABLE waitpoints (
  id            text PRIMARY KEY CHECK (id ~ '^wpt_[A-Za-z0-9_-]{1,64}$'),
  run_id        text NOT NULL,
  workspace_id  text NOT NULL,
  node_id       text NOT NULL CHECK (char_length(node_id) BETWEEN 1 AND 200),
  step_seq      integer NOT NULL CHECK (step_seq >= 1),
  event_name    text NOT NULL CHECK (event_name ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  match_key     text NOT NULL CHECK (char_length(match_key) BETWEEN 1 AND 256),
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'received', 'timed_out', 'closed')),
  payload       jsonb,
  deadline_at   timestamptz NOT NULL,
  settled_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waitpoints_run_step_key UNIQUE (run_id, step_seq),
  CONSTRAINT waitpoints_run_workspace_fk
    FOREIGN KEY (run_id, workspace_id) REFERENCES runs (id, workspace_id) ON DELETE CASCADE,
  -- Only a received row carries a payload, and every row past pending says when it moved.
  CONSTRAINT waitpoints_payload_check CHECK (status = 'received' OR payload IS NULL),
  CONSTRAINT waitpoints_settled_check CHECK ((status = 'pending') = (settled_at IS NULL))
);

-- Delivery looks up pending rows by (workspace, event, key); settled rows drop out of the index.
CREATE INDEX waitpoints_pending_match_idx ON waitpoints (workspace_id, event_name, match_key)
  WHERE status = 'pending';

GRANT SELECT, UPDATE ON waitpoints TO relay_api;
GRANT SELECT, INSERT ON waitpoints TO relay_worker;
-- Settling touches only these two columns; the binding, key and deadline are fixed at insert.
GRANT UPDATE (status, settled_at) ON waitpoints TO relay_worker;
GRANT SELECT, DELETE ON waitpoints TO relay_purge;

-- The worker opens pending rows and may only time out or close one; it can never mark one
-- received, so a run can't fake the event it waits for. RLS is on, so every role needs a policy.
ALTER TABLE waitpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY waitpoints_api ON waitpoints FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY waitpoints_api_workspace ON waitpoints AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY waitpoints_worker_read ON waitpoints FOR SELECT TO relay_worker USING (true);
CREATE POLICY waitpoints_worker_open ON waitpoints FOR INSERT TO relay_worker
  WITH CHECK (status = 'pending' AND payload IS NULL AND settled_at IS NULL);
CREATE POLICY waitpoints_worker_settle ON waitpoints FOR UPDATE TO relay_worker
  USING (status = 'pending')
  WITH CHECK (status IN ('timed_out', 'closed') AND payload IS NULL);
CREATE POLICY waitpoints_purge ON waitpoints FOR ALL TO relay_purge USING (true);
