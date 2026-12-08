-- Up Migration
-- REQ-266. Validates 0121's check in its own transaction, under SHARE UPDATE EXCLUSIVE, so claims
-- keep running through the scan. No jobs index: the throttle filters the ready probe row by row,
-- on columns of the row it already walks.
SET lock_timeout = '5s';

ALTER TABLE jobs VALIDATE CONSTRAINT jobs_throttle_check;
