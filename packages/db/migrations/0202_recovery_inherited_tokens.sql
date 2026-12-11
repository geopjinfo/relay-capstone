-- Up Migration
-- REQ-581 follow-up (#279, D-2668). A recovered run starts with its source's ai_tokens_used so
-- budgets keep counting, but /stats summed that balance again as the child's own usage. The
-- inherited balance is kept here so stats can subtract it, even after the source is purged.
-- ADD COLUMN with a constant default doesn't rewrite runs, and there is no CHECK, so this file
-- holds ACCESS EXCLUSIVE only for a catalog change (#250); stats clamp at 0 instead. The backfill
-- is 0203, so it runs after this lock is released.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN recovery_inherited_ai_tokens integer NOT NULL DEFAULT 0;
