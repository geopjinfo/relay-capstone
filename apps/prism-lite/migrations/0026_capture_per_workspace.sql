-- Up Migration
-- REQ-424 part five: prompt capture is switched on per workspace. The single settings row becomes
-- the default workspace's, and a workspace with no row has capture off. Each stored body names its
-- workspace, so a read can only return a body from the reader's own workspace. Both tables are
-- small or only written while capture is on; lock_timeout keeps a busy table from stalling the
-- deploy.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.capture_settings ADD COLUMN workspace_id text;
UPDATE prism.capture_settings SET workspace_id = 'ws_default';
ALTER TABLE prism.capture_settings
  DROP CONSTRAINT capture_settings_pkey,
  DROP COLUMN singleton,
  ALTER COLUMN workspace_id SET NOT NULL,
  ADD CONSTRAINT capture_settings_pkey PRIMARY KEY (workspace_id),
  ADD CONSTRAINT capture_settings_workspace_id_check
    CHECK (workspace_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$');

-- Bodies stored so far came only from unscoped calls, which belong to the default workspace. The
-- constant default fills them without a rewrite; new writes must then say whose body it is.
ALTER TABLE prism.request_bodies ADD COLUMN workspace_id text NOT NULL DEFAULT 'ws_default';
ALTER TABLE prism.request_bodies ALTER COLUMN workspace_id DROP DEFAULT;

-- Every body has its workspace's settings row, so the purge can walk the settings rows and never
-- has to guess a retention. Deleting a row by hand deletes that workspace's bodies with it.
ALTER TABLE prism.request_bodies
  ADD CONSTRAINT request_bodies_workspace_fkey FOREIGN KEY (workspace_id)
    REFERENCES prism.capture_settings (workspace_id) ON DELETE CASCADE NOT VALID;
ALTER TABLE prism.request_bodies VALIDATE CONSTRAINT request_bodies_workspace_fkey;

-- The purge reads each workspace's oldest bodies; this also serves the cascade.
CREATE INDEX request_bodies_workspace_created
  ON prism.request_bodies (workspace_id, created_at, request_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    -- A workspace's first change creates its row.
    GRANT INSERT ON prism.capture_settings TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it capture access after it is provisioned';
  END IF;
END
$$;
