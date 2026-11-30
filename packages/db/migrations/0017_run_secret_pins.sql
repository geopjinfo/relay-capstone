-- Up Migration
-- The secret versions a run uses (REQ-223 part two, D-311): name to version, pinned by the
-- trigger in the transaction that inserts the run, so a put after the trigger doesn't change
-- what a queued or retrying run sends. Names and numbers only, never a value. A constant default
-- adds the column without rewriting the table.
SET lock_timeout = '5s';

ALTER TABLE runs
  ADD COLUMN secret_pins jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT runs_secret_pins_object CHECK (jsonb_typeof(secret_pins) = 'object');
