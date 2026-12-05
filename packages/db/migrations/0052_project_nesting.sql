-- Up Migration
-- REQ-451, D-1180. Projects nest like folders, inside one workspace and at most five deep.
SET lock_timeout = '5s';

ALTER TABLE projects ADD COLUMN parent_id text;
-- The composite key keeps a parent in its child's workspace, whoever writes the row.
ALTER TABLE projects ADD CONSTRAINT projects_parent_fkey
  FOREIGN KEY (parent_id, workspace_id) REFERENCES projects (id, workspace_id);
ALTER TABLE projects ADD CONSTRAINT projects_parent_not_self CHECK (parent_id <> id);
-- Every workflow lands in the default project, so it stays where a person can always find it.
ALTER TABLE projects ADD CONSTRAINT projects_default_root CHECK (NOT is_default OR parent_id IS NULL);
CREATE INDEX projects_parent_idx ON projects (workspace_id, parent_id) WHERE parent_id IS NOT NULL;

DO $migration$
BEGIN
  EXECUTE format($ddl$
    CREATE FUNCTION relay_project_parent_guard() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, %I, pg_temp AS $body$
    DECLARE
      parent_depth integer;
      loops boolean;
      subtree integer;
    BEGIN
      IF NEW.parent_id IS NULL THEN
        RETURN NEW;
      END IF;
      -- Above READ COMMITTED the walk below reads the snapshot taken before the lock, so it could
      -- miss a move just committed and close a loop; SERIALIZABLE doesn't see a READ COMMITTED
      -- writer's conflict either. Only READ COMMITTED gives the walk a fresh snapshot.
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'change a project''s parent at READ COMMITTED'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'projects_parent_isolation';
      END IF;
      -- One parent change at a time per workspace: two moves checked side by side could each
      -- pass and still close a loop between them.
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.project_tree.' || NEW.workspace_id, 0));
      WITH RECURSIVE up (id, parent_id, depth) AS (
        SELECT id, parent_id, 1 FROM projects
        WHERE id = NEW.parent_id AND workspace_id = NEW.workspace_id
        UNION ALL
        SELECT p.id, p.parent_id, up.depth + 1 FROM projects p
        JOIN up ON p.id = up.parent_id AND p.workspace_id = NEW.workspace_id
        WHERE up.depth < 6
      )
      SELECT max(depth), coalesce(bool_or(id = NEW.id), false) INTO parent_depth, loops FROM up;
      IF loops THEN
        RAISE EXCEPTION 'a project cannot be moved inside itself'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'projects_parent_cycle';
      END IF;
      WITH RECURSIVE down (id, height) AS (
        SELECT NEW.id, 1
        UNION ALL
        SELECT p.id, down.height + 1 FROM projects p
        JOIN down ON p.parent_id = down.id AND p.workspace_id = NEW.workspace_id
        WHERE down.height < 6
      )
      SELECT max(height) INTO subtree FROM down;
      IF coalesce(parent_depth, 0) + subtree > 5 THEN
        RAISE EXCEPTION 'projects nest at most five deep'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'projects_parent_depth';
      END IF;
      RETURN NEW;
    END;
    $body$
  $ddl$, current_schema());
END;
$migration$;

CREATE TRIGGER project_parent_guard BEFORE INSERT OR UPDATE OF parent_id ON projects
  FOR EACH ROW EXECUTE FUNCTION relay_project_parent_guard();

GRANT UPDATE (parent_id) ON projects TO relay_api;
GRANT INSERT (parent_id) ON projects TO relay_api;
