-- Up Migration
-- Example workflows (REQ-346, D-1801). A production install can load a few example drafts from
-- the checked-in templates and take them away again in one call. The api role has no DELETE on
-- workflows and keeps none: removal goes through one owner function that deletes only a workflow
-- tagged as an example here, and only while it is still the untouched draft that was loaded.
SET lock_timeout = '5s';

CREATE TABLE workflow_examples (
  workspace_id text NOT NULL,
  workflow_id  text NOT NULL,
  template_id  text NOT NULL CHECK (template_id ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- sha256 of the definition as stored at load; removal compares the stored text again, so any
  -- edit (a PUT or a builder commit) keeps the workflow.
  loaded_sha256 bytea NOT NULL CHECK (octet_length(loaded_sha256) = 32),
  loaded_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id),
  FOREIGN KEY (workflow_id, workspace_id) REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

-- One loaded copy of each template per workspace, so a second load adds nothing.
CREATE UNIQUE INDEX workflow_examples_template ON workflow_examples (workspace_id, template_id);

GRANT SELECT, INSERT ON workflow_examples TO relay_api;

ALTER TABLE workflow_examples ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_examples_api ON workflow_examples FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_examples_api_workspace ON workflow_examples AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

DO $$
BEGIN
  -- Returns what happened: removed, or the reason it kept the workflow. The FOR UPDATE on the
  -- workflow row waits for any transaction still inserting a run for it (that insert holds the
  -- row's KEY SHARE lock through the foreign key), so the runs check below sees that run. No job,
  -- approval or run row is locked, so the D-067 order is untouched. Child rows that cascade
  -- (samples, layout, presence, comments, policies, reviews, schedules) belong to the example
  -- and go with it.
  EXECUTE format($f$
    CREATE FUNCTION relay_remove_example(p_workspace text, p_workflow text)
      RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      wf record;
      loaded bytea;
    BEGIN
      SELECT w.status, w.definition INTO wf
        FROM workflows w
       WHERE w.id = p_workflow AND w.workspace_id = p_workspace
         FOR UPDATE;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
      SELECT e.loaded_sha256 INTO loaded
        FROM workflow_examples e
       WHERE e.workspace_id = p_workspace AND e.workflow_id = p_workflow;
      IF NOT FOUND THEN
        RETURN 'not_example';
      END IF;
      IF wf.status <> 'draft'
         OR EXISTS (SELECT 1 FROM workflow_versions v
                     WHERE v.workflow_id = p_workflow AND v.workspace_id = p_workspace) THEN
        RETURN 'published';
      END IF;
      IF EXISTS (SELECT 1 FROM runs r
                  WHERE r.workflow_id = p_workflow AND r.workspace_id = p_workspace) THEN
        RETURN 'has_runs';
      END IF;
      IF sha256(convert_to(wf.definition::text, 'UTF8')) <> loaded
         OR EXISTS (SELECT 1 FROM workflow_builder_drafts d
                     WHERE d.workflow_id = p_workflow AND d.workspace_id = p_workspace) THEN
        RETURN 'edited';
      END IF;
      DELETE FROM workflows w WHERE w.id = p_workflow AND w.workspace_id = p_workspace;
      RETURN 'removed';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_remove_example(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_remove_example(text, text) TO relay_api;
