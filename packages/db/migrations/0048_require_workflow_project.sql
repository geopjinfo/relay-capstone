-- Up Migration
SET lock_timeout = '5s';

ALTER TABLE workflows ADD CONSTRAINT workflows_project_required CHECK (project_id IS NOT NULL) NOT VALID;
