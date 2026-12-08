-- Up Migration
-- Whether a booked model call was answered from the gateway's exact-match cache (REQ-422 part two,
-- D-1775), so the usage page can show a hit rate. A constant default adds the column without
-- rewriting the table; rows booked before it read false, which is what they were for Relay.
SET lock_timeout = '5s';

ALTER TABLE ai_cost_ledger ADD COLUMN cache_hit boolean NOT NULL DEFAULT false;
