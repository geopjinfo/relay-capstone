-- Up Migration
-- Eval runs pinned to a route version (REQ-500 part three, D-1678). A run may call one of its
-- workspace's gateway routes instead of a model. Started with a version, it calls that version;
-- started without one, the worker pins the first version the gateway answers with, so every case
-- of the run, a reclaim included, is scored against the same route steps.
SET lock_timeout = '5s';

ALTER TABLE eval_runs
  -- The gateway's alias rule (packages/clients provider-routes RouteAlias).
  ADD COLUMN route text CHECK (route ~ '^[a-z][a-z0-9-]{0,39}$'),
  -- The gateway answers versions of 1 to 4 digits (x-prism-route-version).
  ADD COLUMN route_version integer CHECK (route_version BETWEEN 1 AND 9999),
  ADD CONSTRAINT eval_runs_route_version_needs_route
    CHECK (route_version IS NULL OR route IS NOT NULL),
  -- A routed run's model is the route's to choose.
  ADD CONSTRAINT eval_runs_route_or_model CHECK (route IS NULL OR model IS NULL);

-- The api names the route (and a version, when the caller picks one) at start; the worker only
-- fills in the version it pinned. Neither may move a run to another route.
GRANT INSERT (route, route_version) ON eval_runs TO relay_api;
GRANT UPDATE (route_version) ON eval_runs TO relay_worker;

