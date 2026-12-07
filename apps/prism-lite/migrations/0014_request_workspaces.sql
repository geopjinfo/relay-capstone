-- Up Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.requests ADD COLUMN workspace_id text;
