-- Up Migration
-- Concurrency keys (REQ-264, D-1694, D-1695). A job may carry the key its run started under and
-- the key's limit; the keyed claim lets at most `limit` jobs of a (workspace, key) hold a lease.
-- Both columns are null on every job without a key, which is every job unless
-- RELAY_CONCURRENCY_KEYS is on. Nullable with no default, so adding them rewrites nothing.
SET lock_timeout = '5s';

ALTER TABLE jobs ADD COLUMN concurrency_key text,
                 ADD COLUMN concurrency_limit integer;
-- NOT VALID: 0120 scans the existing rows under a weaker lock.
ALTER TABLE jobs ADD CONSTRAINT jobs_concurrency_check CHECK (
  (concurrency_key IS NULL AND concurrency_limit IS NULL)
  -- Both IS NOT NULL tests are needed: a CHECK passes on NULL, and NULL BETWEEN gives NULL.
  OR (concurrency_key IS NOT NULL AND concurrency_limit IS NOT NULL
      AND char_length(concurrency_key) <= 200 AND concurrency_limit BETWEEN 1 AND 1000)
) NOT VALID;
