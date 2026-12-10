-- Up Migration
-- REQ-744 (D-2024). In multi mode the fair claim holds each org to its plan's running_jobs live
-- leases, an implicit org-wide concurrency key, so the worker reads the plans while it claims.
-- Read only, and only under '*': the claim is the one worker transaction that spans orgs, and a
-- workspace-scoped one has no reason to see any org's plan.
SET lock_timeout = '5s';

GRANT SELECT ON org_plans TO relay_worker;
CREATE POLICY org_plans_worker_claim ON org_plans FOR SELECT TO relay_worker
  USING (current_setting('relay.workspace_id', true) = '*');
