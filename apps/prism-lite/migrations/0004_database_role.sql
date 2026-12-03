-- Up Migration
-- REQ-597. Role, grant and owner changes take RowExclusive locks on their catalogs.
-- Ownership transfer takes AccessExclusive on the purge function object.
SET lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    BEGIN
      CREATE ROLE prism_gateway NOLOGIN CONNECTION LIMIT 10;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL; -- Another database on the cluster created it first.
    WHEN insufficient_privilege THEN
      RAISE WARNING 'create prism_gateway NOLOGIN CONNECTION LIMIT 10 before configuring the gateway (RUNBOOK)';
      RETURN;
    END;
  END IF;

  IF (SELECT rolconnlimit <> 10 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    BEGIN
      ALTER ROLE prism_gateway CONNECTION LIMIT 10;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'set CONNECTION LIMIT 10 on prism_gateway as a role administrator (RUNBOOK)';
    END;
  END IF;

  BEGIN
    GRANT USAGE, CREATE ON SCHEMA prism TO prism_gateway;
    GRANT SELECT ON prism.keys TO prism_gateway;
    GRANT SELECT, INSERT, UPDATE ON prism.usage TO prism_gateway;
    GRANT SELECT, INSERT, UPDATE, DELETE ON prism.reservations, prism.requests, prism.rate, prism.cache TO prism_gateway;

    -- The purge function must run with Prism privileges even if the gateway changes objects in its schema.
    ALTER FUNCTION prism.purge_retention_batch(integer, integer) OWNER TO prism_gateway;
    ALTER SCHEMA prism OWNER TO prism_gateway;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'could not assign the Prism schema and purge function to prism_gateway; apply the ownership and grants as a role administrator (RUNBOOK)';
  END;
END
$$;
