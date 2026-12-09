-- Up Migration
-- Transactional email outbox (v3 T2, REQ-728, D-2052). The api inserts a verify, reset or invite
-- email in the same transaction as the change that needs it; a worker drains it through the
-- worker's email transport (REQ-626/627), with the row id as the send's idempotency key, so a
-- send survives a restart and a retry is answered from the provider's cache instead of sent
-- again. The body carries a live account token, so it is cleared the moment the row settles.
-- Account email comes before any workspace, so like sessions the table has no workspace_id.
SET lock_timeout = '5s';

CREATE TABLE email_outbox (
  id                  text PRIMARY KEY CHECK (id ~ '^eml_[0-9a-f-]{36}$'),
  template            text NOT NULL CHECK (template IN ('verify_email', 'reset_password', 'invite')),
  to_address          text NOT NULL CHECK (char_length(to_address) BETWEEN 3 AND 320),
  subject             text CHECK (char_length(subject) <= 998),
  body_text           text CHECK (char_length(body_text) <= 100000),
  body_html           text CHECK (char_length(body_html) <= 200000),
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts            integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  lease_owner         text,
  lease_expires_at    timestamptz,
  provider_message_id text CHECK (char_length(provider_message_id) <= 256),
  last_error          text CHECK (char_length(last_error) <= 500),
  created_at          timestamptz NOT NULL DEFAULT now(),
  settled_at          timestamptz,
  -- A pending row has something to send; a settled one keeps no body, so no live link lingers.
  CHECK (status <> 'pending' OR (subject IS NOT NULL AND body_text IS NOT NULL)),
  CHECK (status = 'pending' OR
         (subject IS NULL AND body_text IS NULL AND body_html IS NULL AND settled_at IS NOT NULL))
);
-- The drain's claim: due pending rows, oldest first.
CREATE INDEX email_outbox_due_idx ON email_outbox (next_attempt_at) WHERE status = 'pending';
-- Retention of settled rows.
CREATE INDEX email_outbox_settled_idx ON email_outbox (settled_at) WHERE status <> 'pending';

-- The api only queues. It may read a row's state for support, never its subject or body, which
-- carry a live link; it changes nothing.
GRANT INSERT ON email_outbox TO relay_api;
GRANT SELECT (id, template, to_address, status, attempts, next_attempt_at, provider_message_id,
              last_error, created_at, settled_at)
  ON email_outbox TO relay_api;
-- The worker claims, settles and clears; deleting old settled rows is its only delete here.
GRANT SELECT, DELETE ON email_outbox TO relay_worker;
GRANT UPDATE (subject, body_text, body_html, status, attempts, next_attempt_at, lease_owner,
              lease_expires_at, provider_message_id, last_error, settled_at)
  ON email_outbox TO relay_worker;
