-- Up Migration
-- Email notification channels (REQ-463, D-1340). An outbound endpoint can now be an email
-- address: the worker sends the run event as a short email through its own transport. The
-- constraint swap scans the endpoints once under the table lock; a workspace holds at most 20.
SET lock_timeout = '5s';

ALTER TABLE webhook_endpoints
  DROP CONSTRAINT webhook_endpoints_kind_check,
  ADD CONSTRAINT webhook_endpoints_kind_check
    CHECK (kind IN ('standard', 'slack', 'teams', 'email'));
