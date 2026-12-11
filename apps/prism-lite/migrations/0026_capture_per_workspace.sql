-- Up Migration
-- REQ-424 part five: prompt capture is switched on per workspace. The single settings row becomes
-- the default workspace's, and a workspace with no row has capture off. Each stored body names its
-- workspace, so a read can only return a body from the reader's own workspace.
-- Both tables are locked for the whole migration, including the foreign key check and the index
-- build, which read every stored body: capture is off by default and bodies last at most 90 days,
-- so the table is small or empty, and the RUNBOOK has every gateway stopped while this runs.
-- lock_timeout bounds only the wait for the locks.
SET LOCAL lock_timeout = '5s';
-- In the old purge's order (bodies, then settings), so a sweep still running can't deadlock this.
LOCK TABLE prism.request_bodies, prism.capture_settings IN ACCESS EXCLUSIVE MODE;

ALTER TABLE prism.capture_settings ADD COLUMN workspace_id text;
UPDATE prism.capture_settings SET workspace_id = 'ws_default';
ALTER TABLE prism.capture_settings
  DROP CONSTRAINT capture_settings_pkey,
  DROP COLUMN singleton,
  ALTER COLUMN workspace_id SET NOT NULL,
  ADD CONSTRAINT capture_settings_pkey PRIMARY KEY (workspace_id),
  ADD CONSTRAINT capture_settings_workspace_id_check
    CHECK (workspace_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$');
-- A row deleted by hand read as off before; put it back as off, so the bodies below have a row.
INSERT INTO prism.capture_settings (workspace_id) VALUES ('ws_default')
  ON CONFLICT (workspace_id) DO NOTHING;

-- Bodies stored so far came only from unscoped calls, which belong to the default workspace. The
-- constant default fills them without a rewrite; new writes must then say whose body it is.
ALTER TABLE prism.request_bodies ADD COLUMN workspace_id text NOT NULL DEFAULT 'ws_default';
ALTER TABLE prism.request_bodies ALTER COLUMN workspace_id DROP DEFAULT;

-- Every body has its workspace's settings row, so the purge can walk the settings rows and never
-- has to guess a retention. Deleting a row deletes that workspace's bodies with it.
ALTER TABLE prism.request_bodies
  ADD CONSTRAINT request_bodies_workspace_fkey FOREIGN KEY (workspace_id)
    REFERENCES prism.capture_settings (workspace_id) ON DELETE CASCADE;

-- The purge reads each workspace's oldest bodies; this also serves the cascade.
CREATE INDEX request_bodies_workspace_created
  ON prism.request_bodies (workspace_id, created_at, request_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    -- A workspace's first change creates its row; an api whose audit write fails removes it again.
    GRANT INSERT, DELETE ON prism.capture_settings TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it capture access after it is provisioned';
  END IF;
END
$$;
