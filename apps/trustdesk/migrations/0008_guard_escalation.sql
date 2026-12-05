-- Up Migration
-- REQ-546: a ticket the guard flags for identity bypass, a secret request or an override goes to a
-- person as `guard_flagged`, before any model call. NOT VALID then VALIDATE, so the scan doesn't
-- hold the exclusive lock.
SET lock_timeout = '5s';

ALTER TABLE trustdesk.escalations DROP CONSTRAINT escalations_reason_check;
ALTER TABLE trustdesk.escalations ADD CONSTRAINT escalations_reason_check
  CHECK (reason IN ('low_confidence', 'model_escalated', 'check_failed', 'guard_flagged')) NOT VALID;
ALTER TABLE trustdesk.escalations VALIDATE CONSTRAINT escalations_reason_check;
