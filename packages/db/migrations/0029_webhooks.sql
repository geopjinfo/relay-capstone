-- Up Migration
-- Outbound webhooks (REQ-237, D-339). An endpoint subscribes a URL to run event types in one
-- workspace. The api's change feed relay derives one delivery row per matching endpoint for
-- each run event, in the transaction that moves its cursor, so a delivery is never derived
-- twice or lost. Workers drain due deliveries with SKIP LOCKED, sign each with the endpoint's
-- secret (Standard Webhooks), and retry with backoff for about three days.
SET lock_timeout = '5s';

CREATE TABLE webhook_endpoints (
  id                 text PRIMARY KEY CHECK (id ~ '^whk_[0-9a-f]{24}$'),
  -- The signing secret is sealed under the workspace's data key (REQ-223), so it needs one.
  workspace_id       text NOT NULL REFERENCES workspace_keys (workspace_id),
  url                text NOT NULL CHECK (char_length(url) BETWEEN 8 AND 2048),
  description        text NOT NULL DEFAULT '' CHECK (char_length(description) <= 200),
  event_types        text[] NOT NULL CHECK (cardinality(event_types) BETWEEN 1 AND 16),
  -- Only this workflow's runs; null for every workflow in the workspace.
  workflow_id        text,
  -- The secret sealed with AAD naming the endpoint and version; the version moves on rotation.
  secret_version     integer NOT NULL DEFAULT 1 CHECK (secret_version >= 1),
  secret_ciphertext  bytea NOT NULL,
  disabled_at        timestamptz,
  disabled_reason    text CHECK (disabled_reason IN ('manual', 'failing')),
  -- The first failed attempt since the last success; auto-disable reads it.
  failing_since      timestamptz,
  created_by_user_id text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT webhook_endpoints_disabled_check
    CHECK ((disabled_at IS NULL) = (disabled_reason IS NULL)),
  -- So a delivery can carry the workspace and still reference its endpoint.
  UNIQUE (id, workspace_id)
);
CREATE INDEX webhook_endpoints_workspace_idx ON webhook_endpoints (workspace_id)
  WHERE disabled_at IS NULL;

CREATE TABLE webhook_deliveries (
  id               text PRIMARY KEY CHECK (id ~ '^msg_[0-9a-f]{24}$'),
  workspace_id     text NOT NULL,
  endpoint_id      text NOT NULL,
  -- The run event's position (`<xact_id>-<id>`): one delivery per endpoint and event.
  event_id         text NOT NULL CHECK (event_id ~ '^[0-9]{1,20}-[0-9]{1,20}$'),
  event_type       text NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 64),
  -- The body as it will be sent, fixed when derived, so a retry sends the same bytes' content.
  payload          jsonb NOT NULL,
  state            text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'succeeded', 'dead')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  -- A worker's claim on one attempt; another worker may take it once it lapses.
  lease_owner      text,
  lease_expires_at timestamptz,
  last_attempt_at  timestamptz,
  last_status      integer,
  last_error       text CHECK (char_length(last_error) <= 500),
  delivered_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id),
  CONSTRAINT webhook_deliveries_endpoint_fkey FOREIGN KEY (endpoint_id, workspace_id)
    REFERENCES webhook_endpoints (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT webhook_deliveries_lease_check
    CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
);
-- The drain: pending rows in due order.
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at)
  WHERE state = 'pending';
-- The delivery log, newest first per endpoint.
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (endpoint_id, created_at DESC);
-- Retention deletes finished rows by age.
CREATE INDEX webhook_deliveries_created_idx ON webhook_deliveries (created_at)
  WHERE state <> 'pending';

-- The api manages endpoints, derives deliveries and redelivers. It never rewrites a sealed
-- secret except by rotation, which also moves the version.
GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_endpoints TO relay_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_deliveries TO relay_api;
-- The worker sends: it reads endpoints and records outcomes, and disables a failing endpoint.
GRANT SELECT ON webhook_endpoints TO relay_worker;
GRANT UPDATE (failing_since, disabled_at, disabled_reason, updated_at) ON webhook_endpoints
  TO relay_worker;
-- It also deletes finished deliveries past their retention, so DELETE.
GRANT SELECT, DELETE ON webhook_deliveries TO relay_worker;
GRANT UPDATE (state, attempts, next_attempt_at, lease_owner, lease_expires_at, last_attempt_at,
  last_status, last_error, delivered_at) ON webhook_deliveries TO relay_worker;
GRANT SELECT, DELETE ON webhook_deliveries TO relay_purge;

ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY webhook_endpoints_api ON webhook_endpoints FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY webhook_endpoints_api_workspace ON webhook_endpoints AS RESTRICTIVE FOR ALL
  TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY webhook_endpoints_worker ON webhook_endpoints FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY webhook_deliveries_api ON webhook_deliveries FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY webhook_deliveries_api_workspace ON webhook_deliveries AS RESTRICTIVE FOR ALL
  TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY webhook_deliveries_worker ON webhook_deliveries FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
CREATE POLICY webhook_deliveries_purge ON webhook_deliveries FOR ALL TO relay_purge
  USING (true);
