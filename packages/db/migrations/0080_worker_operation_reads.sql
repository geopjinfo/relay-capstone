-- Up Migration
-- REQ-494 part three, D-1514. A call_operation step reads its pinned operation when it runs, in
-- any workspace (the worker filters by the run's), as it reads connections. Only the columns a
-- call needs: the servers, and each operation's method, path and checks. The worker writes neither
-- table, and never reads the spec's text, defs or full schemas. Grants and policies only: CREATE
-- POLICY holds each table's ACCESS EXCLUSIVE lock for a moment, within lock_timeout.
SET lock_timeout = '5s';

GRANT SELECT (workspace_id, name, version, servers) ON integration_versions TO relay_worker;
GRANT SELECT (workspace_id, name, version, operation_id, method, path, params_check, output_check)
  ON integration_operations TO relay_worker;
CREATE POLICY integration_versions_worker ON integration_versions FOR SELECT TO relay_worker
  USING (true);
CREATE POLICY integration_operations_worker ON integration_operations FOR SELECT TO relay_worker
  USING (true);
