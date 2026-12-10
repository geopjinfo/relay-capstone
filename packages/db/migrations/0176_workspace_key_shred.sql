-- Up Migration
-- REQ-763 part one. Crypto-shred: a workspace's data key can be destroyed, which leaves every
-- secret, connection token, run key and signing secret sealed under it unreadable for good,
-- backups included once they age out. A shredded row keeps its place (secrets reference it) with
-- an empty wrap and the time it was shredded; nothing can put a key back.
SET lock_timeout = '5s';

ALTER TABLE workspace_keys ADD COLUMN shredded_at timestamptz;

-- A key is either live (a wrap, no shred time) or shredded (no wrap, a shred time). The api's
-- rewrap of a shredded row fails this, so a write can't quietly give it a new key.
ALTER TABLE workspace_keys ADD CONSTRAINT workspace_keys_live_or_shredded
  CHECK ((shredded_at IS NULL) = (octet_length(wrapped_key) > 0)) NOT VALID;
-- One row per workspace: the scan is short.
ALTER TABLE workspace_keys VALIDATE CONSTRAINT workspace_keys_live_or_shredded;

-- The api rewraps a key on its next write after a KEK rotation and never shreds one: its update
-- grant narrows to the wrap's columns, so only the owner (the operator's tool, org deletion) can
-- set shredded_at.
REVOKE UPDATE ON workspace_keys FROM relay_api;
GRANT UPDATE (kek_id, wrapped_key, rewrapped_at) ON workspace_keys TO relay_api;
