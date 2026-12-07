-- Up Migration
-- Teams interactive approvals, part one (REQ-462, D-1355). Teams only lets a card's buttons
-- reach a bot, so Relay runs a registered Bot Framework bot. Where that bot is installed (a team
-- channel, a group chat or a personal chat) is learnt from the install activities Teams posts to
-- Relay's messaging endpoint, and kept here so an admin can later point a notification channel
-- at one of them (part two). A conversation stays after the bot is removed, marked removed, so
-- a channel pointing at it can say why it stopped.
SET lock_timeout = '5s';

CREATE TABLE teams_conversations (
  workspace_id      text NOT NULL REFERENCES workspaces (id),
  -- Teams' own ids: the Entra tenant (a GUID) and the conversation, as the activity names them.
  tenant_id         text NOT NULL
    CHECK (tenant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  conversation_id   text NOT NULL CHECK (char_length(conversation_id) BETWEEN 1 AND 255),
  conversation_type text NOT NULL CHECK (conversation_type IN ('channel', 'groupChat', 'personal')),
  -- Where the Bot Connector takes messages for this conversation; checked against the token's
  -- serviceUrl claim and Microsoft's hosts before it is stored.
  service_url       text NOT NULL CHECK (service_url ~ '^https://[^\s/?#]{1,253}(/[^\s?#]{0,255})?$'),
  -- Display text for the console's picker only; ids decide, names never do.
  name              text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  installed_at      timestamptz NOT NULL DEFAULT now(),
  removed_at        timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, conversation_id)
);

GRANT SELECT, INSERT ON teams_conversations TO relay_api;
-- The key and the tenant never change: a conversation id is unique to its tenant.
GRANT UPDATE (conversation_type, service_url, name, installed_at, removed_at, updated_at)
  ON teams_conversations TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE teams_conversations ENABLE ROW LEVEL SECURITY;
CREATE POLICY teams_conversations_api ON teams_conversations FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY teams_conversations_api_workspace ON teams_conversations AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
