-- Up Migration
-- Approval forms (REQ-287 part two, D-1282). A policy version can carry a form schema in the
-- input_schema grammar; each approve or reject under it stores the decider's answers.
SET lock_timeout = '5s';

-- Nullable, so every version written before this stays a gate with no form.
ALTER TABLE approval_policies
  ADD COLUMN form_schema jsonb
    CHECK (form_schema IS NULL OR (jsonb_typeof(form_schema) = 'object'
      AND octet_length(form_schema::text) <= 8192));

CREATE TABLE approval_answers (
  approval_id    text NOT NULL REFERENCES approvals (id) ON DELETE CASCADE,
  workspace_id   text NOT NULL REFERENCES workspaces (id),
  -- Who answered, as the decision names them: a user id, a key id or the demo approver.
  author         text NOT NULL CHECK (char_length(author) BETWEEN 1 AND 200),
  decision       text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  policy_version integer NOT NULL CHECK (policy_version >= 1),
  answers        jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'
    AND octet_length(answers::text) <= 16384),
  answered_at    timestamptz NOT NULL DEFAULT now(),
  -- One approve and one reject per person: an approve vote can still be followed by a reject.
  PRIMARY KEY (approval_id, author, decision)
);

CREATE INDEX approval_answers_workspace_idx ON approval_answers (workspace_id);

-- Answers are evidence of a decision, so nothing updates or deletes them; purge cascades.
GRANT SELECT, INSERT ON approval_answers TO relay_api;

ALTER TABLE approval_answers ENABLE ROW LEVEL SECURITY;
CREATE POLICY approval_answers_api ON approval_answers FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY approval_answers_api_workspace ON approval_answers AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

