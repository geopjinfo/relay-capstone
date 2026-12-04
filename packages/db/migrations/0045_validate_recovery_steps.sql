-- Up Migration
-- Validate separately so the scans do not hold the expansion's exclusive table lock.
SET lock_timeout = '5s';

ALTER TABLE steps VALIDATE CONSTRAINT steps_dispatch_state_check,
  VALIDATE CONSTRAINT steps_carried_check,
  VALIDATE CONSTRAINT steps_carried_send_check;
