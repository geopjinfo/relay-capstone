-- Up Migration
-- Signed-in request limit in multi mode (v3 T6, REQ-787, D-2111): rate_limit_buckets also counts
-- each signed-in user's requests (`session`, keyed by user id). Like 0133, the check is dropped and
-- a strict superset added in the same transaction; the table is UNLOGGED and holds only live
-- windows, so rechecking it takes a moment.
SET lock_timeout = '5s';

ALTER TABLE rate_limit_buckets DROP CONSTRAINT rate_limit_buckets_scope_check;
ALTER TABLE rate_limit_buckets ADD CONSTRAINT rate_limit_buckets_scope_check
  CHECK (scope IN ('hook_ip', 'hook_workflow', 'api_key', 'session', 'signup_ip', 'signup_net'));
