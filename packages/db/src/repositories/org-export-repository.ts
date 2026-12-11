import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';

/**
 * One org's data as a bundle file (REQ-769, D-2502): JSON lines, a header, one line per row in
 * foreign-key order, and a trailer with the row count and a SHA-256 of every line before it.
 */

export interface OrgExportExcludedTable {
  readonly name: string;
  readonly reason: string;
}

/**
 * Tables with a `workspace_id` or `org_id` that stay behind, each with its reason. What travels
 * is `ORG_EXPORT_INCLUDED`; a tenant table in neither list stops the export until someone decides.
 */
export const ORG_EXPORT_EXCLUDED: readonly OrgExportExcludedTable[] = [
  { name: 'ai_operator_usage', reason: "the platform operator's AI key spend, billed here" },
  { name: 'ai_run_keys', reason: "minted at this install's gateway; a new install mints its own" },
  {
    name: 'audit_seals',
    reason: "seal ranges are this install's transaction ids; the header keeps the last hashes",
  },
  { name: 'builder_locks', reason: 'live editing locks, gone within minutes' },
  { name: 'builder_presence', reason: 'who has the builder open right now' },
  { name: 'connection_tokens', reason: 'a cache of short-lived access tokens, fetched on use' },
  { name: 'demo_runs', reason: "the hosted trial's visitor runs, not the org's" },
  { name: 'demo_visitors', reason: "the hosted trial's visitor tracking" },
  { name: 'org_billing', reason: "points at this install's Stripe account" },
  { name: 'org_claim_marks', reason: "the fair claim's place in this install's queue" },
  { name: 'org_invites', reason: "one-time links that point at this install's address" },
  { name: 'org_member_removals', reason: 'a 15-minute undo, bound to this install' },
  { name: 'org_suspensions', reason: "this install's operator decision, not the org's data" },
  { name: 'org_usage_daily', reason: 'counters rolled up again from the runs where they land' },
  { name: 'sample_captures', reason: 'capture links valid for 10 minutes' },
  { name: 'slack_link_codes', reason: 'one-time codes valid for 10 minutes' },
  { name: 'stripe_meter_reports', reason: "usage already reported to this install's Stripe" },
  { name: 'support_grants', reason: "access granted to this install's operator" },
  { name: 'teams_link_codes', reason: 'one-time codes valid for 10 minutes' },
  { name: 'throttle_buckets', reason: "this install's rate counters" },
  { name: 'workspace_invites', reason: "one-time links that point at this install's address" },
];

/**
 * Tables with a `workspace_id` or `org_id` that travel, beside `organizations` and `users`. A new
 * tenant table is in neither this list nor the exclusions until someone decides, and the export
 * refuses to run while one is undecided, so nothing new leaves the install by default. Secrets,
 * webhook secrets and SSO client secrets travel sealed; API keys travel as their SHA-256, so a
 * moved org's keys keep working.
 */
export const ORG_EXPORT_INCLUDED: readonly string[] = [
  'access_policies',
  'ai_budget_holds',
  'ai_budgets',
  'ai_cost_ledger',
  'ai_enum_daily',
  'ai_enum_daily_days',
  'ai_enum_drifts',
  'ai_health_daily',
  'ai_health_daily_days',
  'ai_health_drift_days',
  'ai_health_drifts',
  'ai_insight_digests',
  'ai_spend_anomalies',
  'ai_spend_anomaly_days',
  'ai_spend_daily',
  'api_keys',
  'approval_answers',
  'approval_notices',
  'approval_policies',
  'approval_receipts',
  'approval_votes',
  'approvals',
  'audit_events',
  'bulk_action_runs',
  'bulk_actions',
  'connection_grants',
  'connection_versions',
  'connections',
  'eval_results',
  'eval_runs',
  'eval_schedules',
  'eval_suites',
  'integration_defs',
  'integration_marks',
  'integration_operations',
  'integration_versions',
  'integrations',
  'jobs',
  'kb_chunks',
  'kb_documents',
  'knowledge_bases',
  'org_domains',
  'org_memberships',
  'org_plans',
  'org_settings',
  'org_sso',
  'project_grants',
  'projects',
  'prompts',
  'retry_policies',
  'run_events',
  'run_recoveries',
  'runs',
  'schedules',
  'secrets',
  'security_acceptances',
  'slack_user_links',
  'slug_redirects',
  'steps',
  'teams_conversations',
  'teams_user_links',
  'trigger_idempotency_keys',
  'waitpoints',
  'webhook_deliveries',
  'webhook_endpoints',
  'workflow_builder_drafts',
  'workflow_comments',
  'workflow_examples',
  'workflow_git_sources',
  'workflow_grants',
  'workflow_intake_holds',
  'workflow_review_comments',
  'workflow_reviews',
  'workflow_samples',
  'workflow_secret_bindings',
  'workflow_test_cases',
  'workflow_ui',
  'workflow_versions',
  'workflows',
  'workspace_keys',
  'workspace_memberships',
  'workspace_retention',
  'workspace_settings',
  'workspace_templates',
  'workspaces',
];

/** Account columns that travel; never a password, TOTP secret, session or provider identity. */
export const ORG_EXPORT_USER_COLUMNS: readonly string[] = [
  'id',
  'email',
  'display_name',
  'created_at',
  'email_verified_at',
];

export interface OrgExportTableSummary {
  readonly name: string;
  readonly rows: number;
}

export interface OrgExportAuditHead {
  readonly workspace_id: string;
  readonly seq: number;
  readonly hash: string;
}

export interface OrgExportHeader {
  readonly format: 'relay-org-export';
  readonly version: 1;
  readonly migration: string;
  readonly org_id: string;
  readonly exported_at: string;
  readonly tables: readonly OrgExportTableSummary[];
  readonly audit_heads: readonly OrgExportAuditHead[];
}

export interface OrgExportTrailer {
  readonly end: true;
  readonly rows: number;
  readonly sha256: string;
}

export class UnknownOrgExportError extends Error {
  constructor(readonly orgId: string) {
    super(`no org ${orgId}`);
    this.name = 'UnknownOrgExportError';
  }
}

export class OrgExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgExportError';
  }
}

export interface OrgExportHooks {
  /** Runs inside the export transaction after the first table is counted (tests use it). */
  readonly afterCount?: () => Promise<void>;
}

export interface CatalogTable {
  readonly name: string;
  readonly hasWorkspaceId: boolean;
  readonly hasOrgId: boolean;
  readonly columns: readonly string[];
  readonly pk: readonly string[];
}

export interface ForeignKey {
  readonly child: string;
  readonly parent: string;
  readonly childColumns: readonly string[];
  readonly parentColumns: readonly string[];
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const FETCH_ROWS = 1000;
// Every statement names each parameter once, so Postgres types them whatever the filter uses.
export const PARAMS =
  'WITH RECURSIVE p AS (SELECT $1::text AS org, $2::text[] AS ws, $3::text[] AS users)';

export function q(name: string): string {
  if (!IDENT.test(name)) throw new OrgExportError(`unexpected identifier ${name}`);
  return `"${name}"`;
}

export async function catalogTables(db: pg.ClientBase): Promise<CatalogTable[]> {
  const res = await db.query<{
    name: string;
    has_workspace_id: boolean;
    has_org_id: boolean;
    columns: string[];
    pk: string[] | null;
  }>(
    `SELECT c.relname AS name,
            bool_or(a.attname = 'workspace_id') AS has_workspace_id,
            bool_or(a.attname = 'org_id') AS has_org_id,
            array_agg(a.attname::text ORDER BY a.attnum) AS columns,
            (SELECT array_agg(pa.attname::text ORDER BY k.ord)
               FROM pg_index i
               CROSS JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute pa ON pa.attrelid = i.indrelid AND pa.attnum = k.attnum
              WHERE i.indrelid = c.oid AND i.indisprimary) AS pk
       FROM pg_class c
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relnamespace = current_schema()::regnamespace
        AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      GROUP BY c.oid, c.relname
      ORDER BY c.relname`,
  );
  return res.rows.map((r) => ({
    name: r.name,
    hasWorkspaceId: r.has_workspace_id,
    hasOrgId: r.has_org_id,
    columns: r.columns,
    pk: r.pk ?? [],
  }));
}

// The export orders by the non-deferrable keys only: deferrable ones close the cycles
// (connections -> connection_versions -> connections) a parent-first order can't break. Import
// asks for all of them, and checks every one once its rows are in.
export async function foreignKeys(
  db: pg.ClientBase,
  withDeferrable = false,
): Promise<ForeignKey[]> {
  const res = await db.query<{
    child: string;
    parent: string;
    child_columns: string[];
    parent_columns: string[];
  }>(
    `SELECT ch.relname AS child, pa.relname AS parent,
            array_agg(ca.attname::text ORDER BY k.ord) AS child_columns,
            array_agg(pc.attname::text ORDER BY k.ord) AS parent_columns
       FROM pg_constraint con
       JOIN pg_class ch ON ch.oid = con.conrelid
       JOIN pg_class pa ON pa.oid = con.confrelid
       CROSS JOIN unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(child_att, parent_att, ord)
       JOIN pg_attribute ca ON ca.attrelid = con.conrelid AND ca.attnum = k.child_att
       JOIN pg_attribute pc ON pc.attrelid = con.confrelid AND pc.attnum = k.parent_att
      WHERE con.contype = 'f' AND ($1 OR NOT con.condeferrable) AND con.conparentid = 0
        AND ch.relnamespace = current_schema()::regnamespace
      GROUP BY con.oid, ch.relname, pa.relname
      ORDER BY ch.relname, pa.relname, con.oid`,
    [withDeferrable],
  );
  return res.rows.map((r) => ({
    child: r.child,
    parent: r.parent,
    childColumns: r.child_columns,
    parentColumns: r.parent_columns,
  }));
}

/** The tables an export writes, by name: the org, its people's accounts, and the included list. */
export function orgExportTableNames(catalog: readonly { name: string }[]): string[] {
  const travels = new Set(['organizations', 'users', ...ORG_EXPORT_INCLUDED]);
  return catalog
    .filter((t) => travels.has(t.name))
    .map((t) => t.name)
    .sort();
}

/** Tenant tables nobody has decided about yet: in neither the included nor the excluded list. */
export function undecidedOrgExportTables(
  catalog: readonly { name: string; hasWorkspaceId: boolean; hasOrgId: boolean }[],
): string[] {
  const decided = new Set([...ORG_EXPORT_INCLUDED, ...ORG_EXPORT_EXCLUDED.map((e) => e.name)]);
  return catalog
    .filter((t) => (t.hasWorkspaceId || t.hasOrgId) && !decided.has(t.name))
    .map((t) => t.name)
    .sort();
}

/** Parents before children; a table's key to itself is handled row by row in `rowsSql`. */
function dependencyOrder(
  tables: readonly CatalogTable[],
  fks: readonly ForeignKey[],
): CatalogTable[] {
  const names = new Set(tables.map((t) => t.name));
  const needs = new Map(tables.map((t) => [t.name, new Set<string>()]));
  for (const fk of fks) {
    if (fk.child !== fk.parent && names.has(fk.child) && names.has(fk.parent)) {
      needs.get(fk.child)?.add(fk.parent);
    }
  }
  const byName = new Map(tables.map((t) => [t.name, t]));
  const out: CatalogTable[] = [];
  while (needs.size > 0) {
    const ready = [...needs]
      .filter(([, n]) => n.size === 0)
      .map(([name]) => name)
      .sort();
    if (ready.length === 0) {
      throw new OrgExportError(
        `foreign keys form a cycle among ${[...needs.keys()].sort().join(', ')}`,
      );
    }
    for (const name of ready) {
      const table = byName.get(name);
      if (table !== undefined) out.push(table);
      needs.delete(name);
      for (const n of needs.values()) n.delete(name);
    }
  }
  return out;
}

function filterOf(table: CatalogTable, alias: string): string {
  if (table.name === 'organizations') return `${alias}.id = (SELECT org FROM p)`;
  // The ids gathered once by `namedUsers`.
  if (table.name === 'users') return `${alias}.id = ANY((SELECT users FROM p)::text[])`;
  return tenantFilter(table, alias);
}

export function tenantFilter(table: CatalogTable, alias: string): string {
  const parts: string[] = [];
  if (table.hasOrgId) parts.push(`${alias}.org_id = (SELECT org FROM p)`);
  if (table.hasWorkspaceId) parts.push(`${alias}.workspace_id = ANY((SELECT ws FROM p)::text[])`);
  if (parts.length === 0) throw new OrgExportError(`${table.name} has no org or workspace key`);
  return `(${parts.join(' OR ')})`;
}

function columnsOf(table: CatalogTable): readonly string[] {
  return table.name === 'users' ? ORG_EXPORT_USER_COLUMNS : table.columns;
}

/**
 * One table's rows as JSON, in primary key order. A table with a key to itself (projects, runs,
 * comment threads) is ordered by depth from its roots, so a parent always comes first; a row whose
 * parent isn't in the export is a root.
 */
function rowsSql(table: CatalogTable, selfKeys: readonly ForeignKey[]): string {
  const cols = columnsOf(table)
    .map((c) => `t.${q(c)}`)
    .join(', ');
  const order = (table.pk.length > 0 ? table.pk : table.columns).map((c) => `t.${q(c)}`);
  const from = `${q(table.name)} t WHERE ${filterOf(table, 't')}`;
  if (selfKeys.length === 0) {
    return `${PARAMS} SELECT to_jsonb(s)::text AS row
      FROM (SELECT ${cols} FROM ${from} ORDER BY ${order.join(', ')}) s`;
  }
  const [fk] = selfKeys;
  if (fk === undefined || selfKeys.length > 1 || table.pk.length === 0) {
    throw new OrgExportError(`${table.name} refers to itself in a way the export can't order`);
  }
  const pk = table.pk.map((c) => q(c));
  // The walk carries the key and every column a child's reference points at.
  const carried = [...new Set([...table.pk, ...fk.parentColumns])].map((c) => `t.${q(c)}`);
  const childNull = fk.childColumns.map((c) => `t.${q(c)} IS NULL`).join(' OR ');
  const join = (child: string, parent: string): string =>
    fk.childColumns
      .map((c, i) => `${child}.${q(c)} = ${parent}.${q(fk.parentColumns[i] ?? '')}`)
      .join(' AND ');
  // A row may point at itself (a sealed connection version borrows its own secrets); that
  // reference needs no order, so it neither blocks a root nor joins the walk.
  const other = (a: string, b: string): string =>
    `NOT (${table.pk.map((c) => `${a}.${q(c)} = ${b}.${q(c)}`).join(' AND ')})`;
  return `${PARAMS}, depth AS (
      SELECT ${carried.join(', ')}, 0 AS d FROM ${from}
         AND (${childNull} OR NOT EXISTS (
               SELECT 1 FROM ${q(table.name)} r
                WHERE ${join('t', 'r')} AND ${other('t', 'r')} AND ${filterOf(table, 'r')}))
      UNION ALL
      SELECT ${carried.join(', ')}, depth.d + 1
        FROM ${q(table.name)} t JOIN depth ON ${join('t', 'depth')}
       WHERE ${filterOf(table, 't')} AND ${other('t', 'depth')}
    )
    SELECT to_jsonb(s)::text AS row FROM (
      SELECT ${cols} FROM ${q(table.name)} t
        JOIN depth ON ${pk.map((c) => `depth.${c} = t.${c}`).join(' AND ')}
       ORDER BY depth.d, ${order.join(', ')}
    ) s`;
}

/**
 * Writes one org's bundle, line by line, from a single REPEATABLE READ READ ONLY transaction, so
 * the file is one consistent snapshot while the org keeps running. Rows are read through a cursor,
 * so a large org never sits in memory. Throws UnknownOrgExportError before writing anything.
 */
export async function exportOrgBundle(
  pool: pg.Pool,
  orgId: string,
  onLine: (line: string) => Promise<void>,
  hooks: OrgExportHooks = {},
): Promise<OrgExportTrailer> {
  const client = await pool.connect();
  let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    open = true;
    const org = await client.query('SELECT 1 FROM organizations WHERE id = $1', [orgId]);
    if (org.rowCount !== 1) throw new UnknownOrgExportError(orgId);
    const workspaces = await client.query<{ id: string }>(
      'SELECT id FROM workspaces WHERE org_id = $1 ORDER BY id',
      [orgId],
    );
    const workspaceIds = workspaces.rows.map((r) => r.id);
    const catalog = await catalogTables(client);
    const undecided = undecidedOrgExportTables(catalog);
    if (undecided.length > 0) {
      throw new OrgExportError(
        `decide whether these tables travel (ORG_EXPORT_INCLUDED or ORG_EXPORT_EXCLUDED): ${undecided.join(', ')}`,
      );
    }
    const exported = new Set(orgExportTableNames(catalog));
    const fks = await foreignKeys(client);
    const tables = dependencyOrder(
      catalog.filter((t) => exported.has(t.name)),
      fks,
    );
    // Everyone an exported row names: members (a workspace-only one too, REQ-733), and people who
    // left but still show as a run's trigger, an approval's decider or a key's creator. Gathered
    // once, so the count and the read don't each scan every row that names a user.
    const named = fks.flatMap((fk) => {
      const table = tables.find((t) => t.name === fk.child);
      const [column] = fk.childColumns;
      if (fk.parent !== 'users' || fk.child === 'users' || table === undefined) return [];
      if (column === undefined || fk.childColumns.length !== 1) {
        throw new OrgExportError(`${fk.child} refers to users by a key the export can't follow`);
      }
      return [`SELECT r.${q(column)} AS id FROM ${q(table.name)} r WHERE ${filterOf(table, 'r')}`];
    });
    const users =
      named.length === 0
        ? []
        : (
            await client.query<{ id: string }>(
              `${PARAMS} SELECT DISTINCT id FROM (${named.join(' UNION ALL ')}) n
                WHERE id IS NOT NULL ORDER BY id`,
              [orgId, workspaceIds, []],
            )
          ).rows.map((r) => r.id);
    const params = [orgId, workspaceIds, users];

    const summaries: OrgExportTableSummary[] = [];
    for (const table of tables) {
      const counted = await client.query<{ n: string }>(
        `${PARAMS} SELECT count(*)::text AS n FROM ${q(table.name)} t WHERE ${filterOf(table, 't')}`,
        params,
      );
      summaries.push({ name: table.name, rows: Number(counted.rows[0]?.n ?? 0) });
      if (summaries.length === 1) await hooks.afterCount?.();
    }
    const heads = await client.query<{ workspace_id: string; seq: string; hash: string }>(
      `SELECT DISTINCT ON (workspace_id) workspace_id, seq::text AS seq,
              encode(hash, 'hex') AS hash
         FROM audit_seals WHERE workspace_id = ANY($1::text[])
        ORDER BY workspace_id, seq DESC`,
      [workspaceIds],
    );
    const meta = await client.query<{ migration: string | null; exported_at: string }>(
      `SELECT (SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1) AS migration,
              to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS exported_at`,
    );
    const header: OrgExportHeader = {
      format: 'relay-org-export',
      version: 1,
      migration: meta.rows[0]?.migration ?? '',
      org_id: orgId,
      exported_at: meta.rows[0]?.exported_at ?? '',
      tables: summaries,
      audit_heads: heads.rows.map((h) => ({
        workspace_id: h.workspace_id,
        seq: Number(h.seq),
        hash: h.hash,
      })),
    };

    const hash = createHash('sha256');
    const emit = async (line: string): Promise<void> => {
      hash.update(`${line}\n`);
      await onLine(line);
    };
    await emit(JSON.stringify(header));
    let total = 0;
    for (const [i, table] of tables.entries()) {
      const self = fks.filter((fk) => fk.child === table.name && fk.parent === table.name);
      await client.query(
        `DECLARE org_export_rows NO SCROLL CURSOR FOR ${rowsSql(table, self)}`,
        params,
      );
      let written = 0;
      for (;;) {
        const batch = await client.query<{ row: string }>(
          `FETCH ${String(FETCH_ROWS)} FROM org_export_rows`,
        );
        // The row text goes out as Postgres wrote it: a parse and re-stringify would round
        // bigints past 2^53 and long numerics.
        for (const r of batch.rows) await emit(`{"t":${JSON.stringify(table.name)},"r":${r.row}}`);
        written += batch.rows.length;
        if (batch.rows.length < FETCH_ROWS) break;
      }
      await client.query('CLOSE org_export_rows');
      const expected = summaries[i]?.rows ?? 0;
      // Rows that refer to each other in a loop are never reached from a root.
      if (written !== expected) {
        throw new OrgExportError(
          `${table.name}: read ${String(written)} of ${String(expected)} rows; some refer to each other in a loop`,
        );
      }
      total += written;
    }
    const trailer: OrgExportTrailer = { end: true, rows: total, sha256: hash.digest('hex') };
    await onLine(JSON.stringify(trailer));
    await client.query('COMMIT');
    open = false;
    return trailer;
  } finally {
    // Read only, so a rollback loses nothing; if it fails the connection is already gone and
    // the error that got us here is the one to report.
    if (open) await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

const HeaderSchema = z.object({
  format: z.literal('relay-org-export'),
  version: z.literal(1),
  migration: z.string().min(1),
  org_id: z.string().min(1),
  exported_at: z.string().min(1),
  tables: z.array(z.object({ name: z.string().min(1), rows: z.number().int().nonnegative() })),
  audit_heads: z.array(
    z.object({
      workspace_id: z.string(),
      seq: z.number().int().positive(),
      hash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
});

const TrailerSchema = z.object({
  end: z.literal(true),
  rows: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const RowLineSchema = z.object({ t: z.string().min(1), r: z.record(z.string(), z.unknown()) });

/**
 * Checks a whole bundle: header and trailer shapes, the SHA-256 over every line but the trailer,
 * and that each table's row lines match its header count. Throws on the first problem.
 */
export function verifyOrgBundle(text: string): OrgExportHeader {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length < 2) throw new OrgExportError('bundle has no header or no trailer');
  const header: OrgExportHeader = HeaderSchema.parse(JSON.parse(lines[0] ?? ''));
  const trailer = TrailerSchema.parse(JSON.parse(lines.at(-1) ?? ''));
  const hash = createHash('sha256');
  for (const line of lines.slice(0, -1)) hash.update(`${line}\n`);
  if (hash.digest('hex') !== trailer.sha256) throw new OrgExportError('bundle checksum mismatch');
  const counts = new Map(header.tables.map((t) => [t.name, 0]));
  for (const line of lines.slice(1, -1)) {
    const { t } = RowLineSchema.parse(JSON.parse(line));
    const seen = counts.get(t);
    if (seen === undefined) throw new OrgExportError(`bundle row for undeclared table ${t}`);
    counts.set(t, seen + 1);
  }
  for (const t of header.tables) {
    if (counts.get(t.name) !== t.rows) {
      throw new OrgExportError(`bundle row count off for ${t.name}`);
    }
  }
  if (trailer.rows !== lines.length - 2) throw new OrgExportError('bundle trailer row count off');
  return header;
}

/** The catalog as the catalog test reads it. */
export async function orgExportCatalog(pool: pg.Pool): Promise<{
  readonly tenantTables: readonly string[];
  readonly exported: readonly string[];
  readonly allTables: readonly string[];
}> {
  const client = await pool.connect();
  try {
    const catalog = await catalogTables(client);
    return {
      tenantTables: catalog
        .filter((t) => t.hasWorkspaceId || t.hasOrgId)
        .map((t) => t.name)
        .sort(),
      exported: orgExportTableNames(catalog),
      allTables: catalog.map((t) => t.name).sort(),
    };
  } finally {
    client.release();
  }
}
