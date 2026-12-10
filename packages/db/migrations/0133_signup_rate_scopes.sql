-- Up Migration
-- Sign-up abuse limits (v3 T2, REQ-724, D-2054): rate_limit_buckets also counts sign-up attempts
-- per address (`signup_ip`) and per network (`signup_net`, the IPv4 /24 or IPv6 /48). The table is
-- UNLOGGED and holds only live windows, so rechecking the new constraint takes a moment.
SET lock_timeout = '5s';

ALTER TABLE rate_limit_buckets DROP CONSTRAINT rate_limit_buckets_scope_check;
ALTER TABLE rate_limit_buckets ADD CONSTRAINT rate_limit_buckets_scope_check
  CHECK (scope IN ('hook_ip', 'hook_workflow', 'api_key', 'signup_ip', 'signup_net'));
