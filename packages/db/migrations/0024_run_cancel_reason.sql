-- Up Migration
-- Why a run was cancelled, when it wasn't a person (REQ-234, D-381). The limits sweeper asks for
-- a cancel with a reason; the first request wins, like cancel_requested_at, and whichever side
-- ends the run (the api for an unleased run, the worker at its next checkpoint) writes it as the
-- run's error code. Null for a cancel or reject by a person. Adding a nullable column with no
-- default is a catalog-only change, so the lock is brief.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN cancel_reason text
  CHECK (cancel_reason IN ('run_timeout', 'queue_ttl_expired'));

