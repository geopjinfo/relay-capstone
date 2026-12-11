import pg from 'pg';
import { z } from 'zod';

// The same limit is set on the login in migration 0004, across all gateway instances.
export const PRISM_POOL_MAX = 10;
const roleCheck = z.object({
  ready: z.boolean(),
  migrations_ready: z.boolean(),
  provider_grants_ready: z.boolean(),
  external_grants_ready: z.boolean(),
});

export async function createPrismPool(
  connectionString: string,
  providerConnections = false,
  externalKeys = false,
): Promise<pg.Pool> {
  const pool = new pg.Pool({
    connectionString,
    max: PRISM_POOL_MAX,
    // The HTTP listener waits for this check. Bound authentication and query
    // execution on the client so a stalled database or pooler fails startup.
    connectionTimeoutMillis: 2_000,
    query_timeout: 6_000,
  });
  try {
    const result = await pool.query(
      `
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_roles r
        JOIN pg_catalog.pg_namespace n ON n.nspname = 'prism'
        JOIN pg_catalog.pg_proc p ON p.pronamespace = n.oid
          AND p.proname = 'purge_retention_batch' AND p.prosecdef
          AND p.pronargs = 2
          AND p.proargtypes[0] = 'integer'::pg_catalog.regtype
          AND p.proargtypes[1] = 'integer'::pg_catalog.regtype
        WHERE r.rolname = 'prism_gateway'
          AND r.rolname = session_user AND r.rolname = current_user
          AND r.rolcanlogin AND r.rolconnlimit = $1 AND p.proowner = n.nspowner
          AND n.nspowner <> r.oid AND NOT pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')
          AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE')
          AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid)
          AND NOT EXISTS (
            SELECT 1
            FROM (VALUES
              ('keys', ARRAY['SELECT']),
              ('usage', ARRAY['SELECT', 'INSERT', 'UPDATE']),
              ('reservations', ARRAY['SELECT', 'INSERT', 'UPDATE']),
              ('requests', ARRAY['SELECT', 'INSERT']),
              ('rate', ARRAY['SELECT', 'INSERT', 'UPDATE']),
              ('cache', ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
              ('semantic_cache', ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
              ('capture_settings', ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
              ('request_bodies', ARRAY['SELECT', 'INSERT', 'DELETE']),
              ('model_prices', ARRAY['SELECT']),
              ('routes', ARRAY['SELECT'])
            ) AS required(table_name, privileges)
            CROSS JOIN LATERAL pg_catalog.unnest(required.privileges) AS acl(privilege)
            LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid
              AND c.relname = required.table_name AND c.relkind = 'r'
            WHERE c.oid IS NULL OR NOT pg_catalog.has_table_privilege(r.oid, c.oid, acl.privilege)
          )
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
            WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND pg_catalog.has_table_privilege(
                r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
              )
          )
      ) AS ready,
      (
        pg_catalog.to_regclass('prism.provider_connections') IS NOT NULL
        AND pg_catalog.to_regclass('prism.provider_credentials') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute
          WHERE attrelid = pg_catalog.to_regclass('prism.provider_credentials')
            AND attname = 'connection_id' AND attnum > 0 AND NOT attisdropped
        )
        AND (
          SELECT count(*) = 2 FROM pg_catalog.pg_attribute
          WHERE attrelid IN (pg_catalog.to_regclass('prism.keys'), pg_catalog.to_regclass('prism.requests'))
            AND attname = 'workspace_id' AND atttypid = 'text'::pg_catalog.regtype
            AND attnum > 0 AND NOT attisdropped
        )
        -- 0020 and 0021: without these every log write and replay read would fail, quietly, per call.
        AND (
          SELECT count(*) = 2 FROM pg_catalog.pg_attribute
          WHERE ((attrelid = pg_catalog.to_regclass('prism.requests') AND attname = 'replayed')
              OR (attrelid = pg_catalog.to_regclass('prism.cache') AND attname = 'route_version'))
            AND attnum > 0 AND NOT attisdropped
        )
        -- 0023: the semantic cache's table (REQ-524).
        AND pg_catalog.to_regclass('prism.semantic_cache') IS NOT NULL
      ) AS migrations_ready,
      CASE WHEN $2 THEN coalesce(
        pg_catalog.has_table_privilege(pg_catalog.to_regclass('prism.provider_connections'), 'SELECT')
        AND pg_catalog.has_table_privilege(pg_catalog.to_regclass('prism.provider_connections'), 'INSERT')
        AND pg_catalog.has_column_privilege(pg_catalog.to_regclass('prism.provider_connections'), 'enabled', 'UPDATE')
        AND pg_catalog.has_table_privilege(pg_catalog.to_regclass('prism.provider_credentials'), 'SELECT')
        AND pg_catalog.has_table_privilege(pg_catalog.to_regclass('prism.provider_credentials'), 'INSERT')
        AND pg_catalog.has_table_privilege(pg_catalog.to_regclass('prism.workspace_routes'), 'SELECT')
        AND pg_catalog.has_table_privilege(pg_catalog.to_regclass('prism.workspace_routes'), 'INSERT')
        -- 0024 and 0025: routes are read only with connections on, and every read selects
        -- requires and cache.
        AND (
          SELECT count(*) = 2 FROM pg_catalog.pg_attribute
          WHERE attrelid = pg_catalog.to_regclass('prism.workspace_routes')
            AND attname IN ('requires', 'cache') AND attnum > 0 AND NOT attisdropped
        )
        AND pg_catalog.has_function_privilege(
          pg_catalog.to_regprocedure('prism.set_run_key(text,text,integer,bigint)'), 'EXECUTE'
        )
        -- The function is the gateway's only way to add a key; a direct write grant undoes that.
        AND NOT pg_catalog.has_table_privilege(
          'prism.keys', 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER'
        )
        AND NOT pg_catalog.has_any_column_privilege('prism.keys', 'INSERT, UPDATE')
        AND (
          SELECT bool_and(pg_catalog.has_column_privilege(pg_catalog.to_regclass(t), c, 'UPDATE'))
          FROM (VALUES
            ('prism.provider_connections', 'secret_ref'),
            ('prism.provider_connections', 'key_last_four'),
            ('prism.provider_connections', 'key_fingerprint'),
            ('prism.provider_credentials', 'revoked_at'),
            ('prism.provider_credentials', 'last_error'),
            ('prism.provider_credentials', 'last_error_at')
          ) AS g (t, c)
        ),
        false
      ) ELSE true END AS provider_grants_ready,
      CASE WHEN $3 THEN coalesce(
        pg_catalog.has_function_privilege(
          pg_catalog.to_regprocedure(
            'prism.mint_external_key(text, text, text, text, text[], integer, bigint)'
          ),
          'EXECUTE'
        )
        AND pg_catalog.has_function_privilege(
          pg_catalog.to_regprocedure('prism.revoke_external_key(text, text)'),
          'EXECUTE'
        ),
        false
      ) ELSE true END AS external_grants_ready
    `,
      [PRISM_POOL_MAX, providerConnections, externalKeys],
    );
    const check = roleCheck.parse(result.rows[0]);
    // Migrations first: a table a missing migration would add also fails the grant check, and
    // the migration is what to fix.
    if (!check.migrations_ready) {
      throw new Error(
        'Prism database needs migrations 0013_provider_connections, 0014_request_workspaces, 0017_provider_keys, 0020_request_replayed, 0021_replay_route_version and 0023_semantic_cache (RUNBOOK)',
      );
    }
    if (!check.ready) {
      throw new Error(
        'PRISM_DATABASE_URL must use the provisioned prism_gateway login with its required grants (RUNBOOK)',
      );
    }
    if (!check.provider_grants_ready) {
      throw new Error(
        'With provider connections on, Prism needs migrations 0018_workspace_routes, 0019_run_keys, 0024_route_requirements and 0025_route_cache, and prism_gateway needs the provider connection, credential and route table grants and EXECUTE on prism.set_run_key, with no direct write on prism.keys (RUNBOOK)',
      );
    }
    if (!check.external_grants_ready) {
      throw new Error(
        'prism_gateway needs migration 0022_external_keys and EXECUTE on its key functions (RUNBOOK)',
      );
    }
    return pool;
  } catch (err) {
    await pool.end();
    throw err;
  }
}
