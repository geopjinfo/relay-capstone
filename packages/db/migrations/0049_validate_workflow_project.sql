-- Up Migration
SET lock_timeout = '5s';

ALTER TABLE workflows VALIDATE CONSTRAINT workflows_project_required;
