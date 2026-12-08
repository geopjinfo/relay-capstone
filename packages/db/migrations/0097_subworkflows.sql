-- Up Migration
-- Sub-workflows (REQ-285, D-1650). A call_workflow step parks on a waitpoint of kind child_run
-- that holds the request (the workflow and its input). The worker never creates runs: the api's
-- child-run router starts the child through the trigger service, and the unique key on
-- (parent_run_id, parent_step_seq) makes a second child for one parent step impossible, across
-- worker reclaims and api replicas. The child's end settles the parent's waitpoint through the
-- same conditional update an event delivery uses, after locking only the parent's job row.
SET lock_timeout = '5s';

-- Both tables up front, waitpoints then runs, the order the app's writers take them. LOCK TABLE
-- still takes them one at a time, so a purge (runs, then its waitpoints cascade) can deadlock with
-- this; Postgres aborts one side and the migration is safe to re-run.
LOCK TABLE waitpoints, runs IN ACCESS EXCLUSIVE MODE;

-- Every existing row is an event wait. A child_run row carries its request, an event row none.
ALTER TABLE waitpoints
  ADD COLUMN kind text NOT NULL DEFAULT 'event' CHECK (kind IN ('event', 'child_run')),
  ADD COLUMN request jsonb,
  ADD CONSTRAINT waitpoints_request_check CHECK ((kind = 'child_run') = (request IS NOT NULL));

-- The router's read: pending child_run rows, oldest first. Event rows never enter it.
CREATE INDEX waitpoints_pending_child_idx ON waitpoints (created_at)
  WHERE status = 'pending' AND kind = 'child_run';

-- The worker opens child_run rows under 0054's policies unchanged: pending, no payload, and it
-- may only time them out or close them, so it can never mark a child's result received. Its
-- column grant doesn't reach kind or request, so it can't turn an event row into a child one.

-- A child run names its parent step; depth counts calls from the top run (0) down. One ALTER, so
-- every new check is verified in a single scan of runs (the defaults need no rewrite), and
-- trigger_type gains call_workflow, which a run has exactly when it names a parent. As in 0036,
-- the scan runs under the ACCESS EXCLUSIVE lock; for a large runs table see RUNBOOK "Indexes on a
-- large table".
ALTER TABLE runs
  ADD COLUMN parent_run_id text,
  ADD COLUMN parent_step_seq integer CHECK (parent_step_seq IS NULL OR parent_step_seq >= 1),
  ADD COLUMN call_depth smallint NOT NULL DEFAULT 0 CHECK (call_depth BETWEEN 0 AND 3),
  -- No foreign key: purge can delete a parent before its children, as with failure_of.
  ADD CONSTRAINT runs_parent_check
    CHECK ((parent_run_id IS NULL) = (parent_step_seq IS NULL)
           AND (parent_run_id IS NULL) = (call_depth = 0)),
  DROP CONSTRAINT runs_trigger_type_check,
  ADD CONSTRAINT runs_trigger_type_check
    CHECK (trigger_type IN ('manual', 'webhook', 'schedule', 'on_failure', 'call_workflow')),
  ADD CONSTRAINT runs_call_workflow_check
    CHECK ((trigger_type = 'call_workflow') = (parent_run_id IS NOT NULL));

-- The child key. Partial, so only child runs have an entry; the columns are new, so the build is
-- one more scan of runs under the lock already held.
CREATE UNIQUE INDEX runs_parent_step_key
  ON runs (parent_run_id, parent_step_seq) WHERE parent_run_id IS NOT NULL;

-- A run's parent is fixed when it is created. The worker may update runs (its checkpoints do), so
-- without this a worker could repoint a child at another run's waiting step and the router would
-- deliver a result there. No role, the owner's included, changes parentage after the insert.
CREATE FUNCTION relay_runs_parent_fixed() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.parent_run_id IS DISTINCT FROM OLD.parent_run_id
     OR NEW.parent_step_seq IS DISTINCT FROM OLD.parent_step_seq
     OR NEW.call_depth IS DISTINCT FROM OLD.call_depth
     OR (NEW.trigger_type = 'call_workflow') IS DISTINCT FROM (OLD.trigger_type = 'call_workflow') THEN
    RAISE EXCEPTION 'a run''s parent is fixed when it is created' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER runs_parent_fixed
  BEFORE UPDATE OF parent_run_id, parent_step_seq, call_depth, trigger_type ON runs
  FOR EACH ROW EXECUTE FUNCTION relay_runs_parent_fixed();
