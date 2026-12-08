-- Up Migration
-- The AI route versions a run uses (REQ-416 part three, D-1641): route name to version, pinned by
-- the worker in the result checkpoint of the first step that called the route, so every later
-- call of that route in the run gets the same chain. Names and numbers only. Like 0059, a
-- constant default adds the column without rewriting the table, and the check is NOT VALID so it
-- doesn't scan runs under the ACCESS EXCLUSIVE lock: every existing row holds the default.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN route_pins jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE runs
  ADD CONSTRAINT runs_route_pins_object CHECK (jsonb_typeof(route_pins) = 'object')
  NOT VALID;
