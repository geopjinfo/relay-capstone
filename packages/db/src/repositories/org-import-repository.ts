import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import {
  catalogTables,
  foreignKeys,
  ORG_EXPORT_INCLUDED,
  ORG_EXPORT_USER_COLUMNS,
  PARAMS,
  q,
  tenantFilter,
  type CatalogTable,
  type ForeignKey,
  type OrgExportHeader,
} from './org-export-repository.js';

/**
 * Loads one org's bundle (REQ-769 part two, D-2503) into this install, in one transaction: a
 * new org (`fresh`) or, for a one-org restore (REQ-782), over the same org (`replace`). The org
 * always lands suspended, so nothing runs until an operator has looked and lifts it.
 */

export type OrgImportMode = 'fresh' | 'replace';

export interface OrgImportResult {
  readonly orgId: string;
  readonly mode: OrgImportMode;
  readonly rows: number;
  readonly sha256: string;
  readonly usersReused: number;
}

/** A bundle or install state the import refuses; nothing has been written. */
export class OrgImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgImportError';
  }
}

/**
 * Rows a replace leaves in place: the install's own record of the org (its audit trail and seals,
 * the suspension that a replace requires, billing and usage it already reported, its place in the
 * fair claim, support access). Every other row of the org is deleted and loaded again.
 */
export const ORG_IMPORT_REPLACE_KEEPS: readonly string[] = [
  'ai_operator_usage',
  'audit_events',
  'audit_seals',
  'org_billing',
  'org_claim_marks',
  'org_suspensions',
  'org_usage_daily',
  'stripe_meter_reports',
  'support_grants',
];

// Columns the importing install fills itself: an audit row's transaction id is what the sealer
// orders by, so imported history is sealed in this install's next range.
const FILLED_HERE: Readonly<Record<string, readonly string[]>> = { audit_events: ['tx_id'] };

const BATCH_ROWS = 500;

const HeaderSchema = z.object({
  format: z.literal('relay-org-export'),
  version: z.literal(1),
  migration: z.string().min(1),
  org_id: z.string().min(1),
  exported_at: z.string().min(1),
  tables: z.array(z.object({ name: z.string().min(1), rows: z.number().int().nonnegative() })),
  audit_heads: z.array(
    z.object({ workspace_id: z.string(), seq: z.number().int(), hash: z.string() }),
  ),
});

const TrailerSchema = z.object({
  end: z.literal(true),
  rows: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

// The export writes `{"t":"<table>","r":<row>}`; the row text goes to Postgres untouched, so
// bigints and long numerics arrive exactly as they left.
const ROW_LINE = /^\{"t":"([a-z_][a-z0-9_]*)","r":(\{.*\})\}$/s;

interface Column {
  readonly name: string;
  readonly identity: boolean;
  readonly generated: boolean;
}

async function columnsOf(db: pg.ClientBase): Promise<Map<string, Column[]>> {
  const res = await db.query<{ table: string; name: string; identity: string; generated: string }>(
    `SELECT c.relname AS table, a.attname::text AS name, a.attidentity AS identity,
            a.attgenerated AS generated
       FROM pg_class c
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p')
      ORDER BY c.relname, a.attnum`,
  );
  const out = new Map<string, Column[]>();
  for (const r of res.rows) {
    const list = out.get(r.table) ?? [];
    list.push({ name: r.name, identity: r.identity !== '', generated: r.generated !== '' });
    out.set(r.table, list);
  }
  return out;
}

interface TablePlan {
  readonly table: CatalogTable;
  readonly insert: readonly string[];
  readonly identity: string | null;
  // Columns that point at an identity column of a table loaded earlier, and that table.
  readonly remapped: readonly { column: string; parent: string }[];
  // Identity columns outside the key (a drift's seq) keep their old order only if the whole
  // table is sorted by them before it is loaded.
  readonly wholeTable: boolean;
  // Another table points at this one's generated id, so each old id is mapped to the new one.
  readonly remapParent: boolean;
  // The last old identity loaded, as Postgres printed it: ids must rise through the stream.
  lastId: bigint | null;
}

function planTable(
  table: CatalogTable,
  columns: readonly Column[],
  fks: readonly ForeignKey[],
  identityOf: ReadonlyMap<string, string>,
  remapParents: ReadonlySet<string>,
): TablePlan {
  const filled = new Set(FILLED_HERE[table.name] ?? []);
  const allowed = table.name === 'users' ? new Set(ORG_EXPORT_USER_COLUMNS) : null;
  const insert = columns
    .filter((c) => !c.identity && !c.generated && !filled.has(c.name))
    .filter((c) => allowed === null || allowed.has(c.name))
    .map((c) => c.name);
  const identity = columns.find((c) => c.identity)?.name ?? null;
  // A chunk names its document by (workspace, base, id): only the id column is renumbered.
  const remapped = fks.flatMap((fk) => {
    if (fk.child !== table.name) return [];
    const at = fk.parentColumns.findIndex((c) => identityOf.get(fk.parent) === c);
    const column = fk.childColumns[at];
    return at < 0 || column === undefined ? [] : [{ column, parent: fk.parent }];
  });
  const wholeTable = identity !== null && !table.pk.includes(identity);
  return {
    table,
    insert,
    identity,
    remapped,
    wholeTable,
    remapParent: remapParents.has(table.name),
    lastId: null,
  };
}

/** Loads rows given as raw JSON object texts, in the order given. */
async function loadRows(
  db: pg.ClientBase,
  plan: TablePlan,
  rows: readonly string[],
  orgId: string,
): Promise<void> {
  if (rows.length === 0) return;
  const name = q(plan.table.name);
  await checkConfined(db, plan.table, `[${rows.join(',')}]`, orgId);
  const select = plan.insert.map((c) => {
    const hit = plan.remapped.find((r) => r.column === c);
    return hit === undefined
      ? `r.${q(c)}`
      : `(SELECT m.new_id FROM pg_temp.org_import_ids m
           WHERE m.tbl = '${hit.parent}' AND m.old_id = r.${q(c)})`;
  });
  for (const r of plan.remapped) {
    // A row pointing at a parent the bundle didn't carry would load with a null key.
    const missing = await db.query(
      `SELECT 1 FROM jsonb_populate_recordset(NULL::${name}, $1::jsonb) r
        WHERE r.${q(r.column)} IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pg_temp.org_import_ids m
                           WHERE m.tbl = $2 AND m.old_id = r.${q(r.column)})
        LIMIT 1`,
      [`[${rows.join(',')}]`, r.parent],
    );
    if ((missing.rowCount ?? 0) > 0) {
      throw new OrgImportError(
        `${plan.table.name}.${r.column} points at a ${r.parent} row the bundle doesn't have`,
      );
    }
  }
  const cols = plan.insert.map(q).join(', ');
  const users = plan.table.name === 'users' ? ' ON CONFLICT (id) DO NOTHING' : '';
  if (plan.identity !== null && !plan.wholeTable) {
    // New ids follow bundle order, so that order must be the old ids' order: a run's steps and
    // events are read by id.
    const id = q(plan.identity);
    const order = await db.query<{ ok: boolean | null; first: string | null; last: string | null }>(
      `SELECT bool_and(x.id IS NOT NULL AND (x.prev IS NULL OR x.id > x.prev)) AS ok,
              (array_agg(x.id ORDER BY x.o))[1]::text AS first,
              (array_agg(x.id ORDER BY x.o DESC))[1]::text AS last
         FROM (SELECT r.${id} AS id, r.ordinality AS o,
                      lag(r.${id}) OVER (ORDER BY r.ordinality) AS prev
                 FROM jsonb_populate_recordset(NULL::${name}, $1::jsonb) WITH ORDINALITY r) x`,
      [`[${rows.join(',')}]`],
    );
    const got = order.rows[0];
    if (
      got === undefined ||
      got.ok !== true ||
      got.first === null ||
      got.last === null ||
      (plan.lastId !== null && BigInt(got.first) <= plan.lastId)
    ) {
      throw new OrgImportError(`bundle rows for ${plan.table.name} are not in id order`);
    }
    plan.lastId = BigInt(got.last);
  }
  if (plan.identity !== null && plan.remapParent) {
    // A parent others point at by its generated id: one row at a time, so each old id maps
    // to the id this install gives it (a knowledge base's documents, a few per base).
    for (const row of rows) {
      const res = await db.query<{ id: string }>(
        `INSERT INTO ${name} (${cols})
         SELECT ${select.join(', ')} FROM jsonb_populate_record(NULL::${name}, $1::jsonb) r
         RETURNING ${q(plan.identity)}::text AS id`,
        [row],
      );
      await db.query(
        `INSERT INTO pg_temp.org_import_ids (tbl, old_id, new_id)
         SELECT $1, ($2::jsonb ->> $3)::bigint, $4::bigint`,
        [plan.table.name, row, plan.identity, res.rows[0]?.id],
      );
    }
    return;
  }
  const order =
    plan.identity !== null && plan.wholeTable ? `r.${q(plan.identity)}` : 'r.ordinality';
  await db.query(
    `INSERT INTO ${name} (${cols})
     SELECT ${select.join(', ')}
       FROM jsonb_populate_recordset(NULL::${name}, $1::jsonb) WITH ORDINALITY AS r
      ORDER BY ${order}${users}`,
    [`[${rows.join(',')}]`],
  );
}

/**
 * Refuses a row that belongs to another org: its org key must be the bundle's org, and each
 * workspace it names is noted and checked against the org's workspaces once all rows are in.
 */
async function checkConfined(
  db: pg.ClientBase,
  table: CatalogTable,
  rows: string,
  orgId: string,
): Promise<void> {
  const from = `jsonb_populate_recordset(NULL::${q(table.name)}, $1::jsonb) r`;
  if (table.name === 'users') {
    // A user already here is reused only when it is the same person: same id, same email.
    const clash = await db.query<{ id: string }>(
      `SELECT r.id FROM ${from} JOIN users u ON u.id = r.id
        WHERE lower(u.email) IS DISTINCT FROM lower(r.email) LIMIT 1`,
      [rows],
    );
    if (clash.rows[0] !== undefined) {
      throw new OrgImportError(`user ${clash.rows[0].id} is here with another email`);
    }
    return;
  }
  if (table.name === 'organizations') {
    const other = await db.query(`SELECT 1 FROM ${from} WHERE r.id IS DISTINCT FROM $2`, [
      rows,
      orgId,
    ]);
    if ((other.rowCount ?? 0) > 0) throw new OrgImportError('bundle has a row for another org');
    return;
  }
  if (table.hasOrgId) {
    // Where a row has both keys, a null org key is allowed only beside a workspace key.
    const keyed = table.hasWorkspaceId
      ? ' AND (r.org_id IS NOT NULL OR r.workspace_id IS NULL)'
      : '';
    const other = await db.query(
      `SELECT 1 FROM ${from} WHERE r.org_id IS DISTINCT FROM $2${keyed} LIMIT 1`,
      [rows, orgId],
    );
    if ((other.rowCount ?? 0) > 0) {
      throw new OrgImportError(`bundle has a ${table.name} row of another org`);
    }
  }
  if (table.hasWorkspaceId && !table.hasOrgId) {
    const none = await db.query(`SELECT 1 FROM ${from} WHERE r.workspace_id IS NULL LIMIT 1`, [
      rows,
    ]);
    if ((none.rowCount ?? 0) > 0) {
      throw new OrgImportError(`bundle has a ${table.name} row of another org`);
    }
  }
  if (table.hasWorkspaceId) {
    await db.query(
      `INSERT INTO pg_temp.org_import_workspaces (id)
       SELECT DISTINCT r.workspace_id FROM ${from} WHERE r.workspace_id IS NOT NULL
       ON CONFLICT DO NOTHING`,
      [rows],
    );
  }
}

/**
 * The checks the triggers that were off would have made on a row-by-row load, and that a hand
 * edited bundle could break: every workspace a row names is the org's own, the project tree
 * has no loop and nests at most five deep, and no step mid-dispatch carries evidence. (A
 * workflow's project and slug are NOT NULL columns, which hold with triggers off.)
 */
async function checkInvariants(db: pg.ClientBase, orgId: string): Promise<void> {
  const stray = await db.query<{ id: string }>(
    `SELECT s.id FROM pg_temp.org_import_workspaces s
      WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = s.id AND w.org_id = $1) LIMIT 1`,
    [orgId],
  );
  if (stray.rows[0] !== undefined) {
    throw new OrgImportError(`bundle has rows in workspace ${stray.rows[0].id}, not this org's`);
  }
  const tree = await db.query(
    `WITH RECURSIVE up (id, workspace_id, parent_id, depth, path) AS (
       SELECT p.id, p.workspace_id, p.parent_id, 1, ARRAY[p.id]
         FROM projects p JOIN workspaces w ON w.id = p.workspace_id AND w.org_id = $1
       UNION ALL
       SELECT up.id, up.workspace_id, p.parent_id, up.depth + 1, up.path || p.id
         FROM up JOIN projects p ON p.id = up.parent_id
        WHERE up.depth <= 5 AND NOT p.id = ANY(up.path))
     SELECT 1 FROM up
      WHERE up.depth > 5
         OR (up.parent_id IS NOT NULL AND up.parent_id = ANY(up.path))
      LIMIT 1`,
    [orgId],
  );
  if ((tree.rowCount ?? 0) > 0) {
    throw new OrgImportError('bundle projects loop or nest more than five deep');
  }
  // A step mid-dispatch can't arrive already proven to have had no effect: that evidence is
  // only ever recorded by the worker that dispatched it.
  const dispatch = await db.query(
    `SELECT 1 FROM steps s JOIN runs r ON r.id = s.run_id
       JOIN workspaces w ON w.id = r.workspace_id AND w.org_id = $1
      WHERE s.status = 'dispatching' AND s.dispatch_state IS DISTINCT FROM 'pending'
        AND s.dispatch_state IS DISTINCT FROM 'unknown'
      LIMIT 1`,
    [orgId],
  );
  if ((dispatch.rowCount ?? 0) > 0) {
    throw new OrgImportError('bundle has a dispatching step with recorded evidence');
  }
  // Another org's address can't be claimed through an old name of this one.
  const redirect = await db.query<{ old_slug: string }>(
    `SELECT r.old_slug FROM slug_redirects r
      WHERE r.org_id = $1 AND r.kind = 'org' AND r.expires_at > now()
        AND (EXISTS (SELECT 1 FROM organizations o WHERE o.slug = r.old_slug AND o.id <> $1)
          OR EXISTS (SELECT 1 FROM slug_redirects x
                      WHERE x.kind = 'org' AND x.old_slug = r.old_slug AND x.org_id <> $1
                        AND x.expires_at > now()))
      LIMIT 1`,
    [orgId],
  );
  if (redirect.rows[0] !== undefined) {
    throw new OrgImportError(
      `bundle redirects ${redirect.rows[0].old_slug}, another org's address`,
    );
  }
}

// The export never writes a blank line, and every line counts toward the checksum, so a blank
// one means the file was edited.
async function* bundleLines(lines: AsyncIterable<string>): AsyncGenerator<string> {
  for await (const line of lines) {
    if (line === '') throw new OrgImportError('bundle has a blank line');
    yield line;
  }
}

/**
 * Loads a bundle from its lines. Checks the header against this install before writing, the
 * trailer's checksum before committing, and every foreign key of the org's rows after loading;
 * any failure rolls the whole import back.
 */
export async function importOrgBundle(
  pool: pg.Pool,
  lines: AsyncIterable<string>,
  options: { readonly mode: OrgImportMode; readonly actor: string },
): Promise<OrgImportResult> {
  const reader = bundleLines(lines)[Symbol.asyncIterator]();
  const first = await reader.next();
  if (first.done === true) throw new OrgImportError('bundle is empty');
  const hash = createHash('sha256');
  hash.update(`${first.value}\n`);
  let header: OrgExportHeader;
  try {
    header = HeaderSchema.parse(JSON.parse(first.value));
  } catch {
    throw new OrgImportError('bundle header is not a relay-org-export header');
  }
  const orgId = header.org_id;
  const declared = new Map(header.tables.map((t) => [t.name, t.rows]));

  const client = await pool.connect();
  let open = false;
  try {
    await client.query('BEGIN');
    open = true;
    // Triggers would add rows the bundle already carries (a run's first event, a workspace's
    // default project); foreign keys are checked by hand once every row is in.
    await client.query("SET LOCAL session_replication_role = 'replica'").catch((err: unknown) => {
      throw new OrgImportError(
        `this login can't load rows with triggers off (${err instanceof Error ? err.message : String(err)}); use the database owner that runs migrations`,
      );
    });
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('relay.org_import.' || $1, 0))",
      [orgId],
    );
    const migration = await client.query<{ name: string | null }>(
      'SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1',
    );
    if (migration.rows[0]?.name !== header.migration) {
      throw new OrgImportError(
        `bundle is from migration ${header.migration}; this install is at ${migration.rows[0]?.name ?? 'none'}`,
      );
    }
    // On a replace, lock in D-037's order, jobs -> approvals -> runs -> org_suspensions ->
    // organizations: hold the org's jobs so no claim or lease starts on a row this import is
    // about to delete, and keep each fencing token so it only ever goes up. A fresh import has
    // none.
    await client.query(
      `CREATE TEMP TABLE org_import_leases ON COMMIT DROP AS
         SELECT run_id, lease_version FROM jobs WHERE org_id = $1 AND $2 ORDER BY run_id FOR UPDATE`,
      [orgId, options.mode === 'replace'],
    );
    if (options.mode === 'replace') {
      // Then approvals, runs, and the suspension and org rows, so a decision can't deadlock
      // with the delete and nobody lifts the suspension while the org is half loaded.
      for (const table of ['approvals', 'runs']) {
        await client.query(
          `SELECT 1 FROM ${table} t
            WHERE t.workspace_id IN (SELECT id FROM workspaces WHERE org_id = $1)
            ORDER BY t.id FOR UPDATE`,
          [orgId],
        );
      }
      await client.query('SELECT 1 FROM org_suspensions WHERE org_id = $1 FOR UPDATE', [orgId]);
      await client.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [orgId]);
    }
    const exists = await client.query<{ suspended: boolean; leased: number }>(
      `SELECT EXISTS (SELECT 1 FROM org_suspensions s WHERE s.org_id = o.id) AS suspended,
              (SELECT count(*)::int FROM jobs j WHERE j.org_id = o.id AND j.state = 'leased') AS leased
         FROM organizations o WHERE o.id = $1`,
      [orgId],
    );
    const current = exists.rows[0];
    if (options.mode === 'fresh' && current !== undefined) {
      throw new OrgImportError(
        `org ${orgId} is already on this install; restore it with --replace`,
      );
    }
    if (options.mode === 'replace') {
      if (current === undefined) {
        throw new OrgImportError(
          `org ${orgId} is not on this install; import it without --replace`,
        );
      }
      if (!current.suspended) {
        throw new OrgImportError(`suspend org ${orgId} before replacing it`);
      }
      if (current.leased > 0) {
        throw new OrgImportError(
          `org ${orgId} has ${String(current.leased)} job(s) still leased; wait for them to end`,
        );
      }
    }

    const catalog = await catalogTables(client);
    const known = new Set(catalog.map((t) => t.name));
    // Only what an export writes: an excluded table holds the install's own state.
    const accepted = new Set(['organizations', 'users', ...ORG_EXPORT_INCLUDED]);
    for (const name of declared.keys()) {
      if (!known.has(name) || !accepted.has(name)) {
        throw new OrgImportError(`bundle has table ${name}, which this install doesn't import`);
      }
    }
    const columns = await columnsOf(client);
    const fksAll = await foreignKeys(client, true);
    const identityOf = new Map<string, string>();
    for (const [table, cols] of columns) {
      const id = cols.find((c) => c.identity);
      if (id !== undefined) identityOf.set(table, id.name);
    }
    const remapParents = new Set(
      fksAll
        .filter((fk) => fk.parentColumns.some((c) => identityOf.get(fk.parent) === c))
        .map((fk) => fk.parent),
    );
    const byName = new Map(catalog.map((t) => [t.name, t]));
    // Keys the hand check below can't see: a bundle's user column that is a key, or a table
    // outside every org that points into one. Refuse until the import learns about them.
    for (const fk of fksAll) {
      const child = byName.get(fk.child);
      const parent = byName.get(fk.parent);
      if (child === undefined || child.hasOrgId || child.hasWorkspaceId) continue;
      if (child.name === 'organizations') continue;
      const carried =
        child.name === 'users' && fk.childColumns.some((c) => ORG_EXPORT_USER_COLUMNS.includes(c));
      const intoOrg =
        fk.parent === 'organizations' ||
        (parent !== undefined && (parent.hasOrgId || parent.hasWorkspaceId));
      const fixedUp = child.name === 'users' && fk.childColumns.join(',') === 'last_workspace_id';
      if (carried || (intoOrg && !fixedUp)) {
        throw new OrgImportError(
          `${fk.child}.${fk.childColumns.join(',')} is a key this import doesn't check yet`,
        );
      }
    }
    await client.query(
      'CREATE TEMP TABLE org_import_ids (tbl text, old_id bigint, new_id bigint, PRIMARY KEY (tbl, old_id)) ON COMMIT DROP',
    );
    await client.query(
      'CREATE TEMP TABLE org_import_workspaces (id text PRIMARY KEY) ON COMMIT DROP',
    );

    const workspaceIds = async (): Promise<string[]> =>
      (
        await client.query<{ id: string }>('SELECT id FROM workspaces WHERE org_id = $1', [orgId])
      ).rows.map((r) => r.id);

    let oldWorkspaces: string[] = [];
    if (options.mode === 'replace') {
      // Every row of the org except what the install keeps. Foreign keys are off, so the
      // order doesn't matter, and they are checked once the bundle is in.
      const ws = await workspaceIds();
      oldWorkspaces = ws;
      for (const table of catalog) {
        if (!(table.hasOrgId || table.hasWorkspaceId)) continue;
        if (ORG_IMPORT_REPLACE_KEEPS.includes(table.name)) continue;
        await client.query(
          `${PARAMS} DELETE FROM ${q(table.name)} t WHERE ${tenantFilter(table, 't')}`,
          [orgId, ws, []],
        );
      }
      await client.query('DELETE FROM organizations WHERE id = $1', [orgId]);
    }

    const usersBefore = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
    let rows = 0;
    let usersInBundle = 0;
    let plan: TablePlan | null = null;
    let pending: string[] = [];
    const seen = new Map<string, number>();
    const flush = async (): Promise<void> => {
      if (plan !== null && pending.length > 0) {
        // A replace keeps the install's own record (its audit trail), so the bundle's is skipped.
        if (!(options.mode === 'replace' && ORG_IMPORT_REPLACE_KEEPS.includes(plan.table.name))) {
          await loadRows(client, plan, pending, orgId);
        }
      }
      pending = [];
    };

    let trailerLine: string | null = null;
    for (;;) {
      const next = await reader.next();
      if (next.done === true) break;
      const line = next.value;
      if (line.startsWith('{"end":')) {
        trailerLine = line;
        const after = await reader.next();
        if (after.done !== true) throw new OrgImportError('bundle has lines after its trailer');
        break;
      }
      hash.update(`${line}\n`);
      const m = ROW_LINE.exec(line);
      const name = m?.[1];
      const row = m?.[2];
      if (name === undefined || row === undefined) {
        throw new OrgImportError(`bundle line ${String(rows + 2)} is not a row line`);
      }
      if (plan === null || plan.table.name !== name) {
        await flush();
        if (seen.has(name)) throw new OrgImportError(`bundle rows for ${name} are not together`);
        const table = byName.get(name);
        const cols = columns.get(name);
        if (table === undefined || cols === undefined || !declared.has(name)) {
          throw new OrgImportError(`bundle row for undeclared table ${name}`);
        }
        plan = planTable(table, cols, fksAll, identityOf, remapParents);
        seen.set(name, 0);
      }
      seen.set(name, (seen.get(name) ?? 0) + 1);
      if (name === 'users') usersInBundle++;
      pending.push(row);
      rows++;
      if (!plan.wholeTable && pending.length >= BATCH_ROWS) await flush();
    }
    await flush();

    if (trailerLine === null) throw new OrgImportError('bundle has no trailer; it was cut short');
    let trailer: z.infer<typeof TrailerSchema>;
    try {
      trailer = TrailerSchema.parse(JSON.parse(trailerLine));
    } catch {
      throw new OrgImportError('bundle trailer is malformed');
    }
    const sha256 = hash.digest('hex');
    if (sha256 !== trailer.sha256) throw new OrgImportError('bundle checksum mismatch');
    if (trailer.rows !== rows) throw new OrgImportError('bundle trailer row count off');
    for (const [name, count] of declared) {
      if ((seen.get(name) ?? 0) !== count) {
        throw new OrgImportError(`bundle row count off for ${name}`);
      }
    }

    const landed = await client.query('SELECT 1 FROM organizations WHERE id = $1', [orgId]);
    if (landed.rowCount !== 1) throw new OrgImportError(`bundle has no row for org ${orgId}`);
    // Another org's live redirect may hold the address; that raises like a taken slug.
    await client.query(
      `SELECT relay_check_slug_free('org', $1, (SELECT slug FROM organizations WHERE id = $1))`,
      [orgId],
    );
    const ws = await workspaceIds();
    await checkInvariants(client, orgId);
    if (options.mode === 'replace' && oldWorkspaces.length > 0) {
      // A member's last workspace may be one the replace removed and the bundle didn't bring back.
      await client.query(
        `UPDATE users u SET last_workspace_id = NULL
          WHERE u.last_workspace_id = ANY($1::text[])
            AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = u.last_workspace_id)`,
        [oldWorkspaces],
      );
    }
    // Leases held on the source install mean nothing here; the next lease fences them out. On a
    // replace a token never drops below what this install already handed out for that run.
    await client.query(
      `UPDATE jobs j SET state = CASE WHEN j.state = 'leased' THEN 'ready' ELSE j.state END,
              lease_owner = NULL, lease_expires_at = NULL,
              lease_version = GREATEST(j.lease_version, coalesce(
                (SELECT l.lease_version FROM pg_temp.org_import_leases l WHERE l.run_id = j.run_id),
                -1)) + 1
        WHERE j.org_id = $1
          AND (j.state = 'leased' OR ($2 AND EXISTS (
                SELECT 1 FROM pg_temp.org_import_leases l WHERE l.run_id = j.run_id)))`,
      [orgId, options.mode === 'replace'],
    );
    await client.query(
      'INSERT INTO org_claim_marks (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING',
      [orgId],
    );
    await client.query(
      `INSERT INTO org_suspensions (org_id, reason, suspended_by)
       VALUES ($1, $2, $3) ON CONFLICT (org_id) DO NOTHING`,
      [orgId, `imported from bundle ${sha256.slice(0, 12)}; lift after checking`, options.actor],
    );

    // Triggers were off, so foreign keys are checked here, deferrable ones included.
    for (const fk of fksAll) {
      const child = byName.get(fk.child);
      if (child === undefined) continue;
      // The org row is checked like a tenant row; a user row carries no key (D-2502's columns),
      // and the one key into an org from outside, a user's last workspace, is fixed up above.
      const childScope =
        fk.child === 'organizations'
          ? 'c.id = (SELECT org FROM p)'
          : child.hasOrgId || child.hasWorkspaceId
            ? tenantFilter(child, 'c')
            : null;
      if (childScope === null) continue;
      const notNull = fk.childColumns.map((c) => `c.${q(c)} IS NOT NULL`).join(' AND ');
      const match = fk.childColumns
        .map((c, i) => `pt.${q(fk.parentColumns[i] ?? '')} = c.${q(c)}`)
        .join(' AND ');
      // A tenant parent must be this org's own row; a shared parent (a user, a price) is held
      // so nothing deletes it before this commits.
      const parent = byName.get(fk.parent);
      const scope =
        fk.parent === 'organizations'
          ? ' AND pt.id = (SELECT org FROM p)'
          : parent !== undefined && (parent.hasOrgId || parent.hasWorkspaceId)
            ? ` AND ${tenantFilter(parent, 'pt')}`
            : '';
      const lock = scope === '' ? ' FOR KEY SHARE' : '';
      const broken = await client.query(
        `${PARAMS} SELECT 1 FROM ${q(fk.child)} c
          WHERE ${childScope} AND ${notNull}
            AND NOT EXISTS (SELECT 1 FROM ${q(fk.parent)} pt WHERE ${match}${scope}${lock})
          LIMIT 1`,
        [orgId, ws, []],
      );
      if ((broken.rowCount ?? 0) > 0) {
        throw new OrgImportError(
          `${fk.child}.${fk.childColumns.join(',')} points at a ${fk.parent} row that isn't here`,
        );
      }
    }

    const heads = new Map(header.audit_heads.map((h) => [h.workspace_id, h]));
    await client.query(
      `INSERT INTO audit_events (workspace_id, org_id, actor_type, actor_id, channel, area, action,
                                 target_type, target_id, outcome, summary)
       SELECT w.id, $1, 'system', NULL, 'cli', 'platform', 'org_imported', 'org', $1, 'success',
              jsonb_strip_nulls(jsonb_build_object(
                'mode', $2::text, 'bundle_sha256', $3::text, 'exported_at', $4::text,
                'source_seal', (($5::jsonb) -> w.id)))
         FROM workspaces w WHERE w.org_id = $1`,
      [
        orgId,
        options.mode,
        sha256,
        header.exported_at,
        JSON.stringify(
          Object.fromEntries([...heads].map(([k, h]) => [k, { seq: h.seq, hash: h.hash }])),
        ),
      ],
    );
    const usersAfter = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
    await client.query('COMMIT');
    open = false;
    return {
      orgId,
      mode: options.mode,
      rows,
      sha256,
      usersReused: usersInBundle - ((usersAfter.rows[0]?.n ?? 0) - (usersBefore.rows[0]?.n ?? 0)),
    };
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === '23505') {
      const detail = 'detail' in err && typeof err.detail === 'string' ? err.detail : err.message;
      throw new OrgImportError(`already on this install: ${detail}`);
    }
    throw err;
  } finally {
    if (open) await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}
