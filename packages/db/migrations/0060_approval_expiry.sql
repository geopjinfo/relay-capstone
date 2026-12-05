-- Up Migration
-- Approval expiry (REQ-287 part three, D-1284). A policy version can say how long its gate
-- waits; the api's sweep then rejects a gate left pending past that, as the system.
SET lock_timeout = '5s';

-- Nullable, so every version written before this waits for a decision as long as it takes.
-- One minute to thirty days: shorter can't be read in time, longer is better as a cancel.
ALTER TABLE approval_policies
  ADD COLUMN expires_after_seconds integer
    CHECK (expires_after_seconds IS NULL OR expires_after_seconds BETWEEN 60 AND 2592000);
