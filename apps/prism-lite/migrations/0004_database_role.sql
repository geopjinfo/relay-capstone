-- Up Migration
-- REQ-597. Role and grant changes take RowExclusive locks on their catalogs.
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
    -- Relay's purge login calls into this schema, so keep DDL with the migrator.
    GRANT USAGE ON SCHEMA prism TO prism_gateway;
    GRANT SELECT ON prism.keys TO prism_gateway;
    GRANT SELECT, INSERT, UPDATE ON prism.usage TO prism_gateway;
    GRANT SELECT, INSERT, UPDATE, DELETE ON prism.reservations, prism.requests, prism.rate, prism.cache TO prism_gateway;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'could not grant Prism access to prism_gateway; apply the grants as the Prism migration owner (RUNBOOK)';
  END;
END
$$;
