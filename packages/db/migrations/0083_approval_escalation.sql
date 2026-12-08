-- Up Migration
-- Approval escalation (REQ-488 part one, D-1571). A policy version can name backup approvers who
-- may also decide once the gate has waited a while; the gate's expiry still ends the wait.
SET lock_timeout = '5s';

-- Nullable and empty by default, so every version written before this never escalates. The
-- pairing and ordering rules match the contract's, so no write can store a half-set escalation.
ALTER TABLE approval_policies
  ADD COLUMN escalate_after_seconds integer
    CHECK (escalate_after_seconds IS NULL OR escalate_after_seconds BETWEEN 60 AND 2592000),
  ADD COLUMN escalation_user_ids text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(escalation_user_ids) <= 50 AND relay_text_array_unique(escalation_user_ids)),
  ADD CONSTRAINT approval_policies_escalation_paired
    CHECK ((escalate_after_seconds IS NULL) = (cardinality(escalation_user_ids) = 0)),
  ADD CONSTRAINT approval_policies_escalation_named
    CHECK (escalate_after_seconds IS NULL OR cardinality(approver_user_ids) > 0),
  ADD CONSTRAINT approval_policies_escalation_before_expiry
    CHECK (escalate_after_seconds IS NULL OR expires_after_seconds IS NULL
           OR escalate_after_seconds < expires_after_seconds);
