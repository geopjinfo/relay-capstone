-- Up Migration
-- Email notification channels (REQ-463, D-1340). An outbound endpoint can now be an email
-- address: the worker sends the run event as a short email through its own transport. The
-- constraint swap scans the endpoints once under the table lock; a workspace holds at most 20.
-- A delivery counts its redeliveries, so an email redelivered by hand gets a new idempotency key
-- and the provider sends it again instead of answering from its cache. The constant default makes
-- the column a catalog-only change on a large deliveries table.
SET lock_timeout = '5s';

ALTER TABLE webhook_endpoints
  DROP CONSTRAINT webhook_endpoints_kind_check,
  ADD CONSTRAINT webhook_endpoints_kind_check
    CHECK (kind IN ('standard', 'slack', 'teams', 'email'));

ALTER TABLE webhook_deliveries ADD COLUMN redeliveries integer NOT NULL DEFAULT 0;
