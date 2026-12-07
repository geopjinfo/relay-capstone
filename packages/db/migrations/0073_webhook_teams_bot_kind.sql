-- Up Migration
-- Teams approvals, part two (REQ-462, D-1356). An outbound endpoint can now be `teams_bot`: the
-- worker posts the run event through Relay's registered Teams bot into a conversation the bot is
-- installed in, at that conversation's Bot Connector URL. The constraint swap scans the endpoints
-- once under the table lock; a workspace holds at most 20.
SET lock_timeout = '5s';

ALTER TABLE webhook_endpoints
  DROP CONSTRAINT webhook_endpoints_kind_check,
  ADD CONSTRAINT webhook_endpoints_kind_check
    CHECK (kind IN ('standard', 'slack', 'teams', 'email', 'teams_bot'));
