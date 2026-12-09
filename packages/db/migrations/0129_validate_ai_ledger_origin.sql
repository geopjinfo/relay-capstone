-- Up Migration
-- REQ-338 part two. Validates 0128's checks in their own transaction, under SHARE UPDATE
-- EXCLUSIVE, so workers keep booking calls through the scan.
SET lock_timeout = '5s';

ALTER TABLE ai_cost_ledger VALIDATE CONSTRAINT ai_cost_ledger_origin_check;
ALTER TABLE ai_cost_ledger VALIDATE CONSTRAINT ai_cost_ledger_origin_run_id;
