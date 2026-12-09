-- Up Migration
-- Single-use account tokens (v3 T2, REQ-721, REQ-723, REQ-732, D-2050): the links in verify,
-- reset and invite emails. Only the SHA-256 of a token is kept, so the table alone can't verify
-- an address or reset a password. A token belongs to a person or an invite, not a workspace, so
-- like sessions it has no workspace_id and no workspace RLS: the api checks it before it knows
-- which workspace, if any, the person has.
SET lock_timeout = '5s';

CREATE TABLE account_tokens (
  id            text PRIMARY KEY CHECK (id ~ '^atk_[0-9a-f-]{36}$'),
  purpose       text NOT NULL CHECK (purpose IN ('verify_email', 'reset_password', 'invite')),
  token_sha256  bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  -- A user id for verify and reset, an invite id for an invite.
  subject       text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 128),
  -- The address the link went to, so spending it proves that address.
  email         text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  CHECK (expires_at > created_at)
);
-- Issuing a new token retires the subject's older ones, and resends are counted per subject.
CREATE INDEX account_tokens_subject_idx ON account_tokens (purpose, subject, created_at);
-- Resends are also counted per address, so one inbox can't be flooded through many accounts.
CREATE INDEX account_tokens_email_idx ON account_tokens (purpose, lower(email), created_at);
CREATE INDEX account_tokens_expires_idx ON account_tokens (expires_at);

-- Spending or retiring a token is a column grant; the sweep deletes long-expired rows. The worker
-- and purge never see the table.
GRANT SELECT, INSERT, UPDATE (used_at), DELETE ON account_tokens TO relay_api;
