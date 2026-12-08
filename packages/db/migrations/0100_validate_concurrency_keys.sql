-- Up Migration
-- Validate in a separate transaction so the scan takes only SHARE UPDATE EXCLUSIVE and claims
-- keep running (REQ-264).
SET lock_timeout = '5s';

ALTER TABLE jobs VALIDATE CONSTRAINT jobs_concurrency_check;
