-- Up Migration
-- REQ-596, D-237. Admission writes rate before reservations. Build this index in
-- a separate transaction so its Share lock is never taken under the reservation
-- constraint's AccessExclusive lock. Earlier installs already have the index.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS rate_retention ON prism.rate (minute, key_id);
