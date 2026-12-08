-- Up Migration
-- Approvers chosen from run data (REQ-488 part three, D-1573). A policy version can name a path
-- into the run's trigger input that holds an email; the workspace member with that email decides
-- the gate alongside the named approvers. Rules match the contract's: a gate whose input names
-- nobody still has someone who can decide it, and one whose count needs the assignee's vote still
-- has a way to end.
SET lock_timeout = '5s';

ALTER TABLE approval_policies
  -- Dot-separated keys or array indexes, at most 8 deep: a lookup path, never an expression.
  ADD COLUMN assignee_input_path text
    CHECK (assignee_input_path IS NULL
           OR assignee_input_path ~ '^[A-Za-z0-9_]{1,64}(\.[A-Za-z0-9_]{1,64}){0,7}$'),
  -- 0056's unnamed check: the assignee is one more possible approver.
  DROP CONSTRAINT approval_policies_check,
  ADD CONSTRAINT approval_policies_required_reachable
    CHECK ((cardinality(approver_user_ids) = 0 AND assignee_input_path IS NULL)
           OR required_approvals
              <= cardinality(approver_user_ids) + (assignee_input_path IS NOT NULL)::integer),
  -- An assignee is someone to escalate from, as named approvers are.
  DROP CONSTRAINT approval_policies_escalation_named,
  ADD CONSTRAINT approval_policies_escalation_named
    CHECK (escalate_after_seconds IS NULL OR cardinality(approver_user_ids) > 0
           OR assignee_input_path IS NOT NULL),
  -- If the input names nobody in the workspace, someone else must still be able to decide.
  ADD CONSTRAINT approval_policies_assignee_fallback
    CHECK (assignee_input_path IS NULL OR cardinality(approver_user_ids) > 0
           OR cardinality(escalation_user_ids) > 0),
  -- A count that needs the assignee stalls if the input names nobody new, so the backups' votes
  -- or the expiry must be able to end it.
  ADD CONSTRAINT approval_policies_assignee_count_ends
    CHECK (assignee_input_path IS NULL OR required_approvals <= cardinality(approver_user_ids)
           OR cardinality(escalation_user_ids) > 0 OR expires_after_seconds IS NOT NULL);
