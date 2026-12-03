-- Up Migration
-- REQ-596. AccessExclusive on reservations for the status constraint and Share on requests for its index.
SET lock_timeout = '5s';

ALTER TABLE prism.reservations
  DROP CONSTRAINT reservations_status_check,
  ADD CONSTRAINT reservations_status_check CHECK (status IN ('held', 'settled', 'released', 'expired'));

CREATE INDEX reservations_retention ON prism.reservations ((coalesce(settled_at, created_at)), id)
  WHERE status IN ('settled', 'released', 'expired');
CREATE INDEX requests_retention ON prism.requests (created_at, id);
