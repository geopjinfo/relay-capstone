-- Up Migration
-- Notification channels (REQ-440, D-1140). An outbound endpoint now says what it receives: the
-- signed Standard Webhooks body, or a chat message for a Slack or Teams incoming webhook.
-- Existing endpoints keep the standard body.
SET lock_timeout = '5s';

-- A constant default is stored in the catalog, so no rewrite; the CHECK reads the few rows once.
ALTER TABLE webhook_endpoints
  ADD COLUMN kind text NOT NULL DEFAULT 'standard'
    CHECK (kind IN ('standard', 'slack', 'teams'));
