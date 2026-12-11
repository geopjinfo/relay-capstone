import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import {
  catalogTables,
  foreignKeys,
  ORG_EXPORT_EXCLUDED,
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
  };
}

/** Loads rows given as raw JSON object texts, in the order given. */
async function loadRows(
  db: pg.ClientBase,
  plan: TablePlan,
  rows: readonly string[],
): Promise<void> {
  if (rows.length === 0) return;
  const name = q(plan.table.name);
  const select = plan.insert.map((c) => {
    const hit = plan.remapped.find((r) => r.column === c);
    return hit === undefined
      ? `r.${q(c)}`
      : `(SELECT m.new_id FROM pg_temp.org_import_ids m
           WHERE m.tbl = '${hit.parent}' AND m.old_id = r.${q(c)})`;
  });
  const cols = plan.insert.map(q).join(', ');
  const users = plan.table.name === 'users' ? ' ON CONFLICT (id) DO NOTHING' : '';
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

async function* bundleLines(lines: AsyncIterable<string>): AsyncGenerator<string> {
  for await (const line of lines) if (line !== '') yield line;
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
    const decided = new Set([...ORG_EXPORT_INCLUDED, ...ORG_EXPORT_EXCLUDED.map((e) => e.name)]);
    for (const name of declared.keys()) {
      if (
        !known.has(name) ||
        (name !== 'organizations' && name !== 'users' && !decided.has(name))
      ) {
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
    await client.query(
      'CREATE TEMP TABLE org_import_ids (tbl text, old_id bigint, new_id bigint, PRIMARY KEY (tbl, old_id)) ON COMMIT DROP',
    );

    const workspaceIds = async (): Promise<string[]> =>
      (
        await client.query<{ id: string }>('SELECT id FROM workspaces WHERE org_id = $1', [orgId])
      ).rows.map((r) => r.id);

    if (options.mode === 'replace') {
      // Every row of the org except what the install keeps. Foreign keys are off, so the
      // order doesn't matter, and they are checked once the bundle is in.
      const ws = await workspaceIds();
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
        // A replace keeps the install's own audit trail, so the bundle's copy of it is skipped.
        if (!(options.mode === 'replace' && plan.table.name === 'audit_events')) {
          await loadRows(client, plan, pending);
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
    // A user's last workspace may be one the replace removed and the bundle didn't bring back.
    await client.query(
      `UPDATE users u SET last_workspace_id = NULL
        WHERE last_workspace_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = u.last_workspace_id)`,
    );
    // Leases held on the source install mean nothing here; the next lease fences them out.
    await client.query(
      `UPDATE jobs SET state = 'ready', lease_owner = NULL, lease_expires_at = NULL,
              lease_version = lease_version + 1
        WHERE org_id = $1 AND state = 'leased'`,
      [orgId],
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
      if (child === undefined || !(child.hasOrgId || child.hasWorkspaceId)) continue;
      const notNull = fk.childColumns.map((c) => `c.${q(c)} IS NOT NULL`).join(' AND ');
      const match = fk.childColumns
        .map((c, i) => `p.${q(fk.parentColumns[i] ?? '')} = c.${q(c)}`)
        .join(' AND ');
      const broken = await client.query(
        `${PARAMS} SELECT 1 FROM ${q(fk.child)} c
          WHERE ${tenantFilter(child, 'c')} AND ${notNull}
            AND NOT EXISTS (SELECT 1 FROM ${q(fk.parent)} p WHERE ${match})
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
