-- Up Migration
-- Org request limit in multi mode (v3 T5, REQ-756, D-2189): rate_limit_buckets also counts every
-- platform request an org's sessions and API keys make (`org`, keyed by org id). Like 0133 and
-- 0143, the check is dropped and a strict superset added in the same transaction; the table is
-- UNLOGGED and holds only live windows, so rechecking it takes a moment.
SET lock_timeout = '5s';

ALTER TABLE rate_limit_buckets DROP CONSTRAINT rate_limit_buckets_scope_check;
ALTER TABLE rate_limit_buckets ADD CONSTRAINT rate_limit_buckets_scope_check
  CHECK (scope IN ('hook_ip', 'hook_workflow', 'api_key', 'session', 'org', 'signup_ip', 'signup_net'));
