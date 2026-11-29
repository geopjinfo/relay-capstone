-- Up Migration
-- Tenancy (REQ-210, D1, D-282): organization > workspace > project > workflow. Expand only:
-- every tenant row lands in the one default workspace, and v1 writes keep working unchanged.
SET lock_timeout = '5s';

CREATE TABLE organizations (
  id          text PRIMARY KEY CHECK (id ~ '^org_'),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- The isolation boundary: members, roles, secrets and keys hang off a workspace.
CREATE TABLE workspaces (
  id          text PRIMARY KEY CHECK (id ~ '^ws_'),
  org_id      text NOT NULL REFERENCES organizations (id),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workspaces_org_idx ON workspaces (org_id);

-- A folder for grouping workflows; it holds no secrets of its own (D1).
CREATE TABLE projects (
  id            text PRIMARY KEY CHECK (id ~ '^prj_'),
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT projects_id_workspace_key UNIQUE (id, workspace_id)
);

-- Login and credentials come with REQ-211; this is the identity memberships point at.
CREATE TABLE users (
  id            text PRIMARY KEY CHECK (id ~ '^usr_'),
  email         text NOT NULL,
  display_name  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

-- No org_id on users, so one person can join several organizations later (D1).
CREATE TABLE org_memberships (
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  org_id      text NOT NULL REFERENCES organizations (id),
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, org_id)
);
CREATE INDEX org_memberships_org_idx ON org_memberships (org_id);

INSERT INTO organizations (id, name) VALUES ('org_default', 'Default organization');
INSERT INTO workspaces (id, org_id, name) VALUES ('ws_default', 'org_default', 'Default workspace');

-- A constant default is stored in the catalog, so existing rows get it without a table rewrite.
ALTER TABLE workflows ADD COLUMN workspace_id text NOT NULL DEFAULT 'ws_default'
  REFERENCES workspaces (id);
ALTER TABLE workflows ADD COLUMN project_id text;
ALTER TABLE runs ADD COLUMN workspace_id text NOT NULL DEFAULT 'ws_default';
ALTER TABLE steps ADD COLUMN workspace_id text NOT NULL DEFAULT 'ws_default';
ALTER TABLE approvals ADD COLUMN workspace_id text NOT NULL DEFAULT 'ws_default';
ALTER TABLE jobs ADD COLUMN workspace_id text NOT NULL DEFAULT 'ws_default';

-- Targets for the composite keys below: a child row names its parent and the parent's workspace.
ALTER TABLE workflows ADD CONSTRAINT workflows_id_workspace_key UNIQUE (id, workspace_id);
ALTER TABLE runs ADD CONSTRAINT runs_id_workspace_key UNIQUE (id, workspace_id);

-- A workflow's project is in the workflow's own workspace.
ALTER TABLE workflows ADD CONSTRAINT workflows_project_workspace_fk
  FOREIGN KEY (project_id, workspace_id) REFERENCES projects (id, workspace_id);

-- Each child row is in its parent's workspace, so a default that is wrong fails the write
-- instead of filing a row under another tenant. No ON UPDATE CASCADE: a cascaded move would lock
-- runs before jobs (against D-067), and the worker's default-workspace writes would then fail, so
-- a workflow that has runs can't change workspace.
ALTER TABLE runs ADD CONSTRAINT runs_workflow_workspace_fk
  FOREIGN KEY (workflow_id, workspace_id) REFERENCES workflows (id, workspace_id);
ALTER TABLE steps ADD CONSTRAINT steps_run_workspace_fk
  FOREIGN KEY (run_id, workspace_id) REFERENCES runs (id, workspace_id) ON DELETE CASCADE;
ALTER TABLE approvals ADD CONSTRAINT approvals_run_workspace_fk
  FOREIGN KEY (run_id, workspace_id) REFERENCES runs (id, workspace_id) ON DELETE CASCADE;
ALTER TABLE jobs ADD CONSTRAINT jobs_run_workspace_fk
  FOREIGN KEY (run_id, workspace_id) REFERENCES runs (id, workspace_id) ON DELETE CASCADE;

CREATE INDEX workflows_workspace_created_idx ON workflows (workspace_id, created_at DESC, id);
CREATE INDEX workflows_project_idx ON workflows (project_id) WHERE project_id IS NOT NULL;
