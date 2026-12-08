-- Up Migration
-- Narrows relay_api's UPDATE on the builder presence tables to the columns the repository writes
-- (issue #617, D-1797), as other tenant tables grant it: the api login can't move a row to
-- another workflow or rewrite whose presence or lock it is.
SET lock_timeout = '5s';

REVOKE UPDATE ON builder_presence FROM relay_api;
GRANT UPDATE (label, editing, seen_at) ON builder_presence TO relay_api;

REVOKE UPDATE ON builder_locks FROM relay_api;
GRANT UPDATE (holder, holder_label, expires_at, taken_from, updated_at) ON builder_locks TO relay_api;
