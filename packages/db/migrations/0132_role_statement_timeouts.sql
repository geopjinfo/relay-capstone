-- Up Migration
-- REQ-746, D-2101. A statement_timeout default on each app role, as 0037 did for idle
-- transactions: the pools send their own as a startup parameter, which PgBouncer in transaction
-- mode drops, so the role default is the backstop. 5s matches every pool's
-- DATABASE_STATEMENT_TIMEOUT_MS default, the purge pool's included (it reads the api's value).
-- Role settings don't pass to member logins; RUNBOOK "Database roles" has the per-login step.
-- A role already at 5s is left alone, one this owner can't alter gets a warning (D-285).
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['relay_api', 'relay_worker', 'relay_purge'] LOOP
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM pg_db_role_setting s JOIN pg_roles g ON g.oid = s.setrole
      WHERE g.rolname = r AND s.setdatabase = 0
        AND 'statement_timeout=5s' = ANY (s.setconfig)
    );
    BEGIN
      EXECUTE format('ALTER ROLE %I SET statement_timeout = %L', r, '5s');
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'could not set statement_timeout on role %; set it as the role owner (RUNBOOK)', r;
    -- Roles are cluster-wide: another database on this cluster applying 0132 at the same moment
    -- can insert the same setting first, which leaves the role as wanted.
    WHEN unique_violation THEN
      NULL;
    END;
  END LOOP;
END
$$;
