-- Up Migration
SET lock_timeout = '5s';

UPDATE workflows AS workflow SET project_id = project.id
FROM projects AS project
WHERE workflow.project_id IS NULL
  AND project.workspace_id = workflow.workspace_id
  AND project.is_default;
