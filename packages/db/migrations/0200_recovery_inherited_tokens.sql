-- Up Migration
-- REQ-581 follow-up (#279, D-2668). A recovered run starts with its source's ai_tokens_used so
-- budgets keep counting, but /stats summed that balance again as the child's own usage. The
-- inherited balance is kept here so stats can subtract it, even after the source is purged.
-- ADD COLUMN with a constant default doesn't rewrite runs; no CHECK, so nothing scans under the
-- ACCESS EXCLUSIVE lock (#250). Stats clamp at 0 instead.
ALTER TABLE runs ADD COLUMN recovery_inherited_ai_tokens integer NOT NULL DEFAULT 0;

-- Only recovery children, few rows; a child whose source was already purged keeps 0.
UPDATE runs child
SET recovery_inherited_ai_tokens = src.ai_tokens_used
FROM runs src
WHERE child.recovery_of = src.id
  AND child.workspace_id = src.workspace_id;
