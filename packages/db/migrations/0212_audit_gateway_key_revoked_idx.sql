-- Up Migration
-- REQ-423, D-2930 (#842, #1316). A gateway key revoke, first call or retry, looks up the key's
-- revoke row with no time bound before it writes one, so a row from any month is found and the
-- gateway's clock decides nothing. This partial index holds only those rows: one small entry per
-- revoked key, keyed the way the lookup reads them.
-- Postgres can't build a partitioned table's index CONCURRENTLY, so this build holds a SHARE lock
-- on audit_events (and so delays audited writes) while it reads every audit row. On a large
-- trail, prebuild it per partition first (RUNBOOK, "Indexes on a large table"); IF NOT EXISTS then
-- makes this a no-op.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS audit_events_gateway_key_revoked ON audit_events (workspace_id, target_id)
  WHERE action = 'ai_gateway_key_revoked' AND target_type = 'ai_gateway_key';
