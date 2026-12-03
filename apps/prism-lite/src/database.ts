import pg from 'pg';
import { z } from 'zod';

// The same limit is set on the login in migration 0004, across all gateway instances.
export const PRISM_POOL_MAX = 10;
const roleCheck = z.object({ ready: z.boolean() });

export async function createPrismPool(connectionString: string): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString, max: PRISM_POOL_MAX });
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
            SELECT 1 FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
            WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND pg_catalog.has_table_privilege(
                r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
              )
          )
      ) AS ready
    `,
      [PRISM_POOL_MAX],
    );
    if (!roleCheck.parse(result.rows[0]).ready) {
      throw new Error('PRISM_DATABASE_URL must use the provisioned prism_gateway login (RUNBOOK)');
    }
    return pool;
  } catch (err) {
    await pool.end();
    throw err;
  }
}
