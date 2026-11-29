-- Up Migration
-- Local login and sessions (REQ-211 part one, D-288). A user's password hash and TOTP secret
-- live in their own table, apart from `users`, so a query or role that reads identities never
-- reads credentials. A session row stores only the SHA-256 of its token; deleting the row
-- revokes it. Sessions belong to a user, not a workspace, so they carry no workspace_id and no
-- workspace RLS: the api finds a session before it knows which workspace a request acts in.
SET lock_timeout = '5s';

CREATE TABLE user_credentials (
  user_id        text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- argon2id in PHC form; the parameters travel in the string, so they can be raised later.
  password_hash  text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  -- The raw RFC 6238 secret (20 bytes). TOTP is required for local login.
  totp_secret    bytea NOT NULL CHECK (octet_length(totp_secret) = 20),
  -- The last accepted 30-second step, so one code can't be used twice.
  totp_last_step bigint NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id             text PRIMARY KEY CHECK (id ~ '^ses_'),
  token_sha256   bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  user_id        text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  method         text NOT NULL CHECK (method IN ('local', 'oidc')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  -- The absolute end; the idle end is last_seen_at plus the api's idle lifetime.
  expires_at     timestamptz NOT NULL,
  user_agent     text CHECK (char_length(user_agent) <= 256),
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

-- The api logs people in and out: it reads users and credentials, records the TOTP step, and
-- creates and deletes sessions. Deleting a session is the one delete the api does; it is how a
-- logout or a revoke takes effect. The worker and purge never see either table.
GRANT SELECT, UPDATE (totp_last_step, updated_at) ON user_credentials TO relay_api;
GRANT SELECT, INSERT, UPDATE (last_seen_at), DELETE ON sessions TO relay_api;
