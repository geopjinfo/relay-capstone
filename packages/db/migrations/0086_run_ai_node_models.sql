-- Up Migration
-- Per-node model choice (REQ-289, D-1506). The worker pins the run's choices from its provider
-- config at the run's first claim with RELAY_AI_NODE_MODELS on, so a retry, a reclaim and every
-- later step of the run ask for the model the run started with, even across a redeploy. Null
-- means not pinned: the flag was off, or the run has no ai or agent node.
SET lock_timeout = '5s';

-- NOT VALID skips a scan of runs under the lock; every existing row is null, and new writes are checked.
ALTER TABLE runs ADD COLUMN ai_node_models jsonb,
  ADD CONSTRAINT runs_ai_node_models_check
    CHECK (ai_node_models IS NULL OR jsonb_typeof(ai_node_models) = 'object') NOT VALID;
