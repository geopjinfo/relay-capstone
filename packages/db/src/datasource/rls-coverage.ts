import type pg from 'pg';

/** The api's restrictive policy on a table keyed by workspace (REQ-219). */
export const WORKSPACE_POLICY_EXPR =
  "(workspace_id = current_setting('relay.workspace_id'::text, true))";

/** The api's restrictive policy on a table keyed by org: the org of the transaction's workspace. */
export const ORG_POLICY_EXPR = `(org_id IN ( SELECT workspaces.org_id
   FROM workspaces
  WHERE (workspaces.id = current_setting('relay.workspace_id'::text, true))))`;

export type RlsRule = 'workspace' | 'org';

export interface RlsException {
  readonly table: string;
  readonly rule: RlsRule;
  readonly reason: string;
}

/**
 * Tables allowed to miss a rule. An exception excuses every problem under its rule, RLS off
 * included, so it's for tables held some stricter way, never for a forgotten ENABLE. Each needs a reason a reviewer can check; an entry that no
 * longer matches a failing table is itself reported, so the list can't go stale.
 */
export const RLS_EXCEPTIONS: readonly RlsException[] = [
  {
    table: 'workspaces',
    rule: 'org',
    reason:
      'The api policy holds it to the one row whose id is the transaction workspace, which is stricter than the org rule.',
  },
];

export interface RlsViolation {
  readonly table: string;
  readonly rule: RlsRule | 'partition' | 'view' | 'stale_exception';
  readonly problem: string;
}

interface TableRow {
  readonly relname: string;
  readonly rls_on: boolean;
  readonly rls_forced: boolean;
  readonly policies: number;
}

type Queryable = Pick<pg.Pool, 'query'>;

async function tablesWith(db: Queryable, column: string, expr: string): Promise<TableRow[]> {
  // Partitions are reached only through their parent, whose policies apply; they're checked
  // separately for having no api privilege at all.
  const res = await db.query<TableRow>(
    `SELECT c.relname, c.relrowsecurity AS rls_on, c.relforcerowsecurity AS rls_forced,
            (SELECT count(*)::int FROM pg_policy p
             WHERE p.polrelid = c.oid AND NOT p.polpermissive AND p.polcmd = '*'
               AND p.polroles = ARRAY['relay_api'::regrole::oid]
               AND pg_get_expr(p.polqual, p.polrelid) = $2
               AND pg_get_expr(p.polwithcheck, p.polrelid) = $2) AS policies
     FROM pg_class c
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = $1 AND NOT a.attisdropped
     WHERE c.relnamespace = current_schema()::regnamespace
       AND c.relkind IN ('r', 'p') AND NOT c.relispartition
     ORDER BY c.relname`,
    [column, expr],
  );
  return res.rows;
}

function judge(rows: readonly TableRow[], rule: RlsRule): RlsViolation[] {
  const out: RlsViolation[] = [];
  for (const row of rows) {
    if (!row.rls_on) out.push({ table: row.relname, rule, problem: 'row-level security is off' });
    // Forcing would hold the owner (migrations, the purge job) to a workspace too.
    if (row.rls_forced) {
      out.push({ table: row.relname, rule, problem: 'row-level security is forced' });
    }
    if (row.policies !== 1) {
      out.push({
        table: row.relname,
        rule,
        problem: `expected one restrictive relay_api ${rule} policy for all commands, found ${String(row.policies)}`,
      });
    }
  }
  return out;
}

/** Tables keyed by workspace, as the catalog says, not as a hand-kept list says. */
export async function workspaceTables(db: Queryable): Promise<string[]> {
  return (await tablesWith(db, 'workspace_id', WORKSPACE_POLICY_EXPR)).map((r) => r.relname);
}

/**
 * Checks every table in the migrated schema against the tenant rules (REQ-703): a
 * `workspace_id` table has RLS on with the api's restrictive workspace policy, an `org_id` table
 * has the api's restrictive org policy, and no partition grants the api anything directly.
 * Returns the violations; an empty list means the schema passes.
 */
export async function checkRlsCoverage(
  db: Queryable,
  exceptions: readonly RlsException[] = RLS_EXCEPTIONS,
): Promise<RlsViolation[]> {
  const found = [
    ...judge(await tablesWith(db, 'workspace_id', WORKSPACE_POLICY_EXPR), 'workspace'),
    ...judge(await tablesWith(db, 'org_id', ORG_POLICY_EXPR), 'org'),
  ];
  // TRUNCATE ignores RLS, and a column grant doesn't show in has_table_privilege.
  const parts = await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE c.relnamespace = current_schema()::regnamespace
       AND (has_table_privilege('relay_api', c.oid,
              'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege('relay_api', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
     ORDER BY 1`,
  );
  for (const p of parts.rows) {
    found.push({
      table: p.relname,
      rule: 'partition',
      problem: 'the api holds a privilege on a partition',
    });
  }
  // A view runs with its owner's rights, and the owner isn't held by RLS, unless it is
  // security_invoker.
  const views = await db.query<{ relname: string }>(
    `SELECT DISTINCT c.relname FROM pg_class c
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname IN ('workspace_id', 'org_id')
       AND NOT a.attisdropped
     WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('v', 'm')
       AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)
       AND (has_table_privilege('relay_api', c.oid, 'SELECT')
            OR has_any_column_privilege('relay_api', c.oid, 'SELECT'))
     ORDER BY 1`,
  );
  for (const v of views.rows) {
    found.push({
      table: v.relname,
      rule: 'view',
      problem: 'the api can read a tenant view that runs with its owner rights',
    });
  }
  const excused = (v: RlsViolation): boolean =>
    exceptions.some((e) => e.table === v.table && e.rule === v.rule);
  const out = found.filter((v) => !excused(v));
  for (const e of exceptions) {
    if (!found.some((v) => v.table === e.table && v.rule === e.rule)) {
      out.push({
        table: e.table,
        rule: 'stale_exception',
        problem: `the ${e.rule} exception no longer matches a failing table; remove it`,
      });
    }
  }
  return out;
}
