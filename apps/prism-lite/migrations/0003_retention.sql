-- Up Migration
-- REQ-596. Keep the AccessExclusive lock limited to replacing the constraint.
-- New writes are checked immediately. Migration 0007 validates existing rows.
SET lock_timeout = '5s';

ALTER TABLE prism.reservations
  DROP CONSTRAINT reservations_status_check,
  ADD CONSTRAINT reservations_status_check
    CHECK (status IN ('held', 'settled', 'released', 'expired')) NOT VALID;
