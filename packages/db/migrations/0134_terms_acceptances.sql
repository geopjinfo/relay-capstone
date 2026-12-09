-- Up Migration
-- Terms and privacy acceptance (v3 T2, REQ-727, D-2056). One row per person per version of the
-- terms they accepted, at sign-up or when a new version asked them again. Rows are only added:
-- an acceptance is a record of what someone agreed to and when, so nothing rewrites it. A
-- person's rows go when the person is deleted. No workspace: acceptance comes before any.
SET lock_timeout = '5s';

CREATE TABLE terms_acceptances (
  user_id        text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- The published document version the person saw, such as `2026-12-01`.
  terms_version  text NOT NULL CHECK (terms_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'),
  context        text NOT NULL CHECK (context IN ('signup', 'reaccept')),
  accepted_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, terms_version)
);
-- The latest acceptance per person, read on sign-in.
CREATE INDEX terms_acceptances_latest_idx ON terms_acceptances (user_id, accepted_at DESC);

GRANT SELECT, INSERT ON terms_acceptances TO relay_api;
