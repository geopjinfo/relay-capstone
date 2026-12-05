-- Up Migration
-- The connection versions a run uses (REQ-460 part two, D-1272): name to version, pinned by the
-- trigger in the transaction that inserts the run, like secret_pins (0017). Names and numbers
-- only. A constant default adds the column without rewriting the table, and the check is added
-- NOT VALID so it doesn't scan runs under the ACCESS EXCLUSIVE lock: every existing row holds the
-- default, and every new or updated row is checked.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN connection_pins jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE runs
  ADD CONSTRAINT runs_connection_pins_object CHECK (jsonb_typeof(connection_pins) = 'object')
  NOT VALID;

-- The worker reads a pinned version and the connection's status at step time, in any workspace,
-- as it reads secrets; it writes neither table.
GRANT SELECT ON connections, connection_versions TO relay_worker;
CREATE POLICY connections_worker ON connections FOR SELECT TO relay_worker USING (true);
CREATE POLICY connection_versions_worker ON connection_versions FOR SELECT TO relay_worker
  USING (true);
