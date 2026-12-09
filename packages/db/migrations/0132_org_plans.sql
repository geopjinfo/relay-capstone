-- Up Migration
-- Plan limits per org (REQ-750, D-2070). The org is the quota boundary (the workspace stays the RLS one), so a plan hangs
-- off the org and its workspaces share it. `limits` holds only the keys the plan sets; a missing
-- or null key is no limit, and the api parses the object with one Zod schema before use. Single
-- mode's one org gets the unlimited plan here. The api reads its own org's row only; who may
-- change a plan (the operator, billing) comes with REQ-780 and REQ-771.
SET lock_timeout = '5s';

CREATE TABLE org_plans (
  org_id      text PRIMARY KEY REFERENCES organizations (id),
  plan_key    text NOT NULL CHECK (plan_key ~ '^[a-z][a-z0-9_]{0,39}$'),
  limits      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(limits) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO org_plans (org_id, plan_key) VALUES ('org_default', 'unlimited');

GRANT SELECT ON org_plans TO relay_api;

ALTER TABLE org_plans ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_plans_api ON org_plans FOR SELECT TO relay_api USING (true);
-- Restrictive for every command, so a write grant added later (REQ-780) is held to the org too.
CREATE POLICY org_plans_api_org ON org_plans AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));
