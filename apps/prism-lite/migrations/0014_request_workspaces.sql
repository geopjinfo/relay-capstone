-- Up Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.requests ADD COLUMN workspace_id text;

-- Requests already recorded by 0013 use their virtual key's workspace at upgrade.
UPDATE prism.requests AS request
SET workspace_id = k.workspace_id
FROM prism.keys AS k
WHERE request.key_id = k.id AND k.workspace_id IS NOT NULL;

-- Legacy requests belong to Relay's default workspace view.
CREATE INDEX requests_workspace_created ON prism.requests
  ((coalesce(workspace_id, 'ws_default')), created_at DESC, id DESC);
