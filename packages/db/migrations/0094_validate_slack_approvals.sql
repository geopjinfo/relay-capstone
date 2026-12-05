-- Up Migration
-- Validate in a separate transaction so the scans take only SHARE UPDATE EXCLUSIVE after 0093
-- releases ACCESS EXCLUSIVE (REQ-461).
SET lock_timeout = '5s';

ALTER TABLE approvals VALIDATE CONSTRAINT approvals_decided_via_check;
ALTER TABLE approvals VALIDATE CONSTRAINT approvals_decision_identity_check;
