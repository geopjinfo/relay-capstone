-- Up Migration
-- What the triage workflow leaves on a ticket (REQ-544): reply drafts a person approves before
-- they're sent, and escalations to a person. Each row keeps the Idempotency-Key of the call that
-- wrote it, so a step Relay retries or reclaims writes once (D-616). Never touched by the seed.
SET lock_timeout = '5s';

CREATE TABLE trustdesk.reply_drafts (
  draft_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id text NOT NULL REFERENCES trustdesk.tickets (ticket_id),
  request_key text NOT NULL UNIQUE,
  text text NOT NULL CHECK (text <> ''),
  citations jsonb NOT NULL CHECK (jsonb_typeof(citations) = 'array'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent')),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);
CREATE INDEX reply_drafts_ticket ON trustdesk.reply_drafts (ticket_id);

CREATE TABLE trustdesk.escalations (
  escalation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id text NOT NULL REFERENCES trustdesk.tickets (ticket_id),
  request_key text NOT NULL UNIQUE,
  reason text NOT NULL CHECK (reason IN ('low_confidence', 'model_escalated', 'check_failed')),
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX escalations_ticket ON trustdesk.escalations (ticket_id);

