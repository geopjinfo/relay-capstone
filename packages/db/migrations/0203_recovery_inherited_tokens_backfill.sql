-- Up Migration
-- REQ-581 follow-up (#279, D-2668). Fills 0202's column for recovery children made before it.
-- runs.recovery_of has no index, so this scans runs, but in its own transaction after 0202 has
-- committed: it takes ROW EXCLUSIVE and locks only the child rows it updates, so claims,
-- checkpoints and reads go on (#250). A child whose source was already purged keeps 0.
UPDATE runs child
SET recovery_inherited_ai_tokens = src.ai_tokens_used
FROM runs src
WHERE child.recovery_of = src.id
  AND child.workspace_id = src.workspace_id;
