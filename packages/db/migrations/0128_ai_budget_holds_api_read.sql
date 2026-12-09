-- Up Migration
-- REQ-338 part two (D-1937). The api reads live holds so a live simulation's budget check counts
-- room a running step holds. Its own migration, so no one transaction locks both holds and the
-- ledger: a worker's transactions take those two in both orders. 0070's restrictive workspace
-- policy still applies, so the api sees only its own workspace's holds.
SET lock_timeout = '5s';

GRANT SELECT ON ai_budget_holds TO relay_api;
CREATE POLICY ai_budget_holds_api_read ON ai_budget_holds FOR SELECT TO relay_api USING (true);
