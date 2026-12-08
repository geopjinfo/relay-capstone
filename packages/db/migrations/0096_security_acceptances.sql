-- Up Migration
-- Accepted security risks (REQ-602, D-1577). An owner or admin can accept a security page
-- warning with a reason and an optional review date. The warning's subject (its target, version
-- and path) is stored as it was, so a new version, key or admin is a new warning and shows again.
SET lock_timeout = '5s';

CREATE TABLE security_acceptances (
  id           text PRIMARY KEY CHECK (id ~ '^acc_[A-Za-z0-9_-]{1,64}$'),
  workspace_id text NOT NULL REFERENCES workspaces (id),
  code         text NOT NULL CHECK (code ~ '^[a-z][a-z_]{0,63}$'),
  subject      text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 600),
  reason       text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  review_at    timestamptz,
  accepted_by  text NOT NULL CHECK (char_length(accepted_by) BETWEEN 1 AND 200),
  accepted_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  revoked_by   text CHECK (char_length(revoked_by) BETWEEN 1 AND 200),
  CONSTRAINT security_acceptances_revoked_pair CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT security_acceptances_review_later CHECK (review_at IS NULL OR review_at > accepted_at)
);

-- One live acceptance per warning; a revoked one stays as history.
CREATE UNIQUE INDEX security_acceptances_live
  ON security_acceptances (workspace_id, code, subject) WHERE revoked_at IS NULL;

-- Rows are never deleted or rewritten; only revoking sets its two columns.
GRANT SELECT, INSERT ON security_acceptances TO relay_api;
GRANT UPDATE (revoked_at, revoked_by) ON security_acceptances TO relay_api;

ALTER TABLE security_acceptances ENABLE ROW LEVEL SECURITY;
CREATE POLICY security_acceptances_api ON security_acceptances FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY security_acceptances_api_workspace ON security_acceptances AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
