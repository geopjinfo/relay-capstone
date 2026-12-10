-- Up Migration
-- REQ-752 part four, D-2322. A write that adds tenant content (a knowledge-base document, a
-- workflow sample or capture) is held to the plan's storage_bytes, so the api needs the org's
-- whole storage while its role sees only the transaction's workspace. This owner's function
-- returns that one number for the org of relay.workspace_id and nothing else.
-- It is relay_org_usage's storage line (0192, D-2321) summed over the org: pg_column_size of
-- run inputs, step outputs (through their runs), workflow samples and knowledge-base chunk text
-- and embeddings, archived workspaces included, so the gate and the usage page never disagree.
-- It skips 0192's other counts and its owner/admin check: any writer is held to the plan.
-- The api runs it under the usage read's 5 s statement_timeout and answers 503 past it.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_plan_storage() RETURNS bigint
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
      v_kb bigint := 0;
    BEGIN
      SELECT w.org_id INTO v_org FROM workspaces w
       WHERE w.id = current_setting('relay.workspace_id', true);
      IF v_org IS NULL THEN
        RAISE EXCEPTION 'relay_plan_storage needs relay.workspace_id' USING ERRCODE = '42501';
      END IF;
      -- Knowledge bases exist only on a pgvector server (0105), so their tables may be missing.
      IF to_regclass('kb_chunks') IS NOT NULL THEN
        EXECUTE $kb$
          SELECT coalesce(sum(pg_column_size(c.text) + pg_column_size(c.embedding)), 0)::bigint
            FROM kb_chunks c JOIN workspaces w ON w.id = c.workspace_id
           WHERE w.org_id = $1
        $kb$ INTO v_kb USING v_org;
      END IF;
      -- Per workspace as 0192 reads it: runs by their workspace index, steps by their run key.
      RETURN v_kb + (
        SELECT coalesce(sum(
                 coalesce((SELECT sum(pg_column_size(r.input)) FROM runs r
                            WHERE r.workspace_id = w.id), 0)
               + coalesce((SELECT sum(pg_column_size(s.output)) FROM runs r
                             JOIN steps s ON s.run_id = r.id
                            WHERE r.workspace_id = w.id), 0)
               + coalesce((SELECT sum(pg_column_size(x.data)) FROM workflow_samples x
                            WHERE x.workspace_id = w.id), 0)), 0)::bigint
          FROM workspaces w WHERE w.org_id = v_org);
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_plan_storage() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_plan_storage() TO relay_api;
