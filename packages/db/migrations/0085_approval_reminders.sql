-- Up Migration
-- Approval reminders and escalation notices (REQ-488 part two, D-1572). A policy version can
-- remind a waiting gate's approvers on a fixed interval; the api's sweep records each notice it
-- sends here, so a reminder or an escalation goes out once however many apis sweep.
SET lock_timeout = '5s';

-- Nullable, so every version written before this sends no reminders.
ALTER TABLE approval_policies
  ADD COLUMN remind_every_seconds integer
    CHECK (remind_every_seconds IS NULL OR remind_every_seconds BETWEEN 300 AND 2592000);

CREATE TABLE approval_notices (
  -- The delivery event id is built from this (`1-<id>`), so it must be a plain number.
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  approval_id  text NOT NULL REFERENCES approvals (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces (id),
  kind         text NOT NULL CHECK (kind IN ('reminder', 'escalated')),
  -- Reminders count from 1 up to the contract's cap; a gate escalates once.
  number       integer NOT NULL CHECK (number BETWEEN 1 AND 20),
  sent_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT approval_notices_escalated_once CHECK (kind = 'reminder' OR number = 1),
  UNIQUE (approval_id, kind, number)
);

-- A notice is never changed; purge removes notices with their approval by cascade.
GRANT SELECT, INSERT ON approval_notices TO relay_api;

ALTER TABLE approval_notices ENABLE ROW LEVEL SECURITY;
CREATE POLICY approval_notices_api ON approval_notices FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY approval_notices_api_workspace ON approval_notices AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
