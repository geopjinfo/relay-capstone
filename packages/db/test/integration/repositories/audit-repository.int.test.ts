import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  auditSealHash,
  createAuditOnceRepository,
  createAuditRepository,
  createDb,
  ensureAuditPartitions,
  SEAL_BATCH_MAX,
  sealAuditEvents,
  sealedRowColumns,
  type NewAuditEvent,
  type SealedAuditRow,
  withWorkspace,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const suffix = randomBytes(4).toString('hex');
const PASSWORD = randomBytes(12).toString('hex');
const LOGINS = {
  api: `relay_api_audit_${suffix}`,
  worker: `relay_worker_audit_${suffix}`,
  purge: `relay_purge_audit_${suffix}`,
};

let db: TestDatabase;
const pools: pg.Pool[] = [];
let n = 0;

function poolAs(login: string): pg.Pool {
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
  pool.on('error', () => undefined);
  pools.push(pool);
  return pool;
}

function event(over: Partial<NewAuditEvent> = {}): NewAuditEvent {
  n += 1;
  return {
    actorType: 'user',
    actorId: 'usr_audit',
    channel: 'console',
    area: 'workflows',
    action: 'published',
    targetType: 'workflow',
    targetId: `wf_audit_${String(n)}`,
    outcome: 'success',
    summary: { after: { status: 'published' } },
    requestId: `req-${String(n)}`,
    traceId: null,
    ...over,
  };
}

async function rowsOf(workspace: string): Promise<SealedAuditRow[]> {
  const res = await sql<SealedAuditRow>`
    SELECT ${sealedRowColumns} FROM audit_events WHERE workspace_id = ${workspace} ORDER BY id`.execute(
    createDb(db.pool),
  );
  return res.rows;
}

interface SealRow {
  seq: string;
  tx_from: string;
  tx_to: string;
  event_count: number;
  first_id: string;
  last_id: string;
  prev_hash: Buffer | null;
  hash: Buffer;
}

async function sealsOf(workspace: string): Promise<SealRow[]> {
  const res = await db.pool.query<SealRow>(
    `SELECT seq, tx_from::text, tx_to::text, event_count, first_id, last_id, prev_hash, hash
     FROM audit_seals WHERE workspace_id = $1 ORDER BY seq`,
    [workspace],
  );
  return res.rows;
}

/**
 * Seals until every committed row is in a batch. A snapshot's xmin is cluster-wide, so another
 * test file's open transaction can hold a batch back for a moment; it never loses a row.
 */
async function sealAll(): Promise<void> {
  const kdb = createDb(db.pool);
  for (let i = 0; i < 200; i += 1) {
    await sealAuditEvents(kdb);
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
       WHERE tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals)`,
    );
    if (left.rows[0]?.n === 0) return;
    await sleep(25);
  }
  throw new Error('audit rows stayed unsealed');
}

/** Recomputes a workspace's chain from its rows, as the audit API's verify will (REQ-215b). */
async function verify(workspace: string): Promise<boolean> {
  const rows = await rowsOf(workspace);
  let prev: Buffer | null = null;
  const seals = await sealsOf(workspace);
  // A row below the last seal's end must sit in some seal's range: none may be slipped in a gap.
  const end = seals.length === 0 ? 0n : BigInt(seals[seals.length - 1]?.tx_to ?? '0');
  const covered = (r: SealedAuditRow): boolean =>
    seals.some((x) => BigInt(r.tx_id) >= BigInt(x.tx_from) && BigInt(r.tx_id) < BigInt(x.tx_to));
  if (rows.some((r) => BigInt(r.tx_id) < end && !covered(r))) return false;
  for (const seal of seals) {
    const batch = rows.filter(
      (r) => BigInt(r.tx_id) >= BigInt(seal.tx_from) && BigInt(r.tx_id) < BigInt(seal.tx_to),
    );
    if (batch.length !== seal.event_count) return false;
    if (Buffer.compare(seal.prev_hash ?? Buffer.alloc(0), prev ?? Buffer.alloc(0)) !== 0) {
      return false;
    }
    const hash = auditSealHash(prev, batch);
    if (!hash.equals(seal.hash)) return false;
    prev = hash;
  }
  return true;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_audit', 'org_default', 'Audit')`,
  );
  for (const [role, login] of Object.entries(LOGINS)) {
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_${role}`);
  }
});
afterAll(async () => {
  for (const pool of pools) await pool.end();
  for (const login of Object.values(LOGINS)) await db.pool.query(`DROP ROLE IF EXISTS ${login}`);
  await db.drop();
});

describe('audit events', () => {
  it('REQ-215: an event is appended to the writer’s workspace, with no seal until sealed', async () => {
    const kdb = createDb(db.pool);
    await createAuditRepository(kdb, { workspaceId: 'ws_audit' }).append(
      event({ summary: { after: { name: 'Refunds' } }, traceId: 'a'.repeat(32) }),
    );
    const [row] = await rowsOf('ws_audit');
    expect(row).toMatchObject({
      actor_type: 'user',
      actor_id: 'usr_audit',
      channel: 'console',
      area: 'workflows',
      action: 'published',
      outcome: 'success',
      summary: '{"after": {"name": "Refunds"}}',
      trace_id: 'a'.repeat(32),
    });
    expect(row?.occurred_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    // The table's checks: a user actor needs its id, the demo token has none.
    await expect(
      createAuditRepository(kdb).append(event({ actorType: 'user', actorId: null })),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      createAuditRepository(kdb).append(event({ actorType: 'demo_token', actorId: 'x' })),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await sealsOf('ws_audit')).toEqual([]);
  });

  it('REQ-215: the sealer chains each workspace’s finished batches, and a changed row breaks it', async () => {
    const kdb = createDb(db.pool);
    await createAuditRepository(kdb, { workspaceId: 'ws_audit' }).append(event());
    await createAuditRepository(kdb).append(event({ actorType: 'demo_token', actorId: null }));
    await sealAll();
    const [seal1] = await sealsOf('ws_audit');
    expect(seal1).toMatchObject({ seq: '1', prev_hash: null, tx_from: '0' });
    const sealedCount = async (): Promise<number> =>
      (await sealsOf('ws_audit')).reduce((a, x) => a + x.event_count, 0);
    expect(await sealedCount()).toBe(2);
    // Nothing new: nothing sealed.
    expect(await sealAuditEvents(kdb)).toMatchObject({ seals: 0, events: 0 });
    await createAuditRepository(kdb, { workspaceId: 'ws_audit' }).append(event());
    await sealAll();
    const seals = await sealsOf('ws_audit');
    expect(seals.length).toBeGreaterThanOrEqual(2);
    expect(seals.map((x) => x.seq)).toEqual(seals.map((_, i) => String(i + 1)));
    for (let i = 1; i < seals.length; i += 1) {
      expect(seals[i]?.prev_hash?.equals(seals[i - 1]?.hash ?? Buffer.alloc(0))).toBe(true);
      // One contiguous range per workspace: each seal starts where the last ended.
      expect(seals[i]?.tx_from).toBe(seals[i - 1]?.tx_to);
    }
    expect(await sealedCount()).toBe(3);
    expect(await verify('ws_audit')).toBe(true);
    expect(await verify('ws_default')).toBe(true);
    // The owner can still change a row by hand; the chain then fails to verify.
    await db.pool.query(
      `UPDATE audit_events SET action = 'created' WHERE workspace_id = 'ws_audit' AND id = $1`,
      [seals[0]?.first_id],
    );
    expect(await verify('ws_audit')).toBe(false);
    await db.pool.query(
      `UPDATE audit_events SET action = 'published' WHERE workspace_id = 'ws_audit' AND id = $1`,
      [seals[0]?.first_id],
    );
    expect(await verify('ws_audit')).toBe(true);
  });

  it('REQ-215: a row from a transaction still open is left for a later batch, never lost', async () => {
    const kdb = createDb(db.pool);
    const writer = await db.pool.connect();
    try {
      await writer.query('BEGIN');
      const open = await writer.query<{ xid: string }>(
        `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome)
         VALUES ('ws_audit', 'system', 'cli', 'members', 'role_changed', 'success')
         RETURNING tx_id::text AS xid`,
      );
      const xid = BigInt(open.rows[0]?.xid ?? '0');
      // A row committed after the open one waits too: no batch passes the oldest open
      // transaction, so the open row can never land in a range already sealed.
      await createAuditRepository(kdb, { workspaceId: 'ws_audit' }).append(event());
      await sealAuditEvents(kdb);
      for (const seal of await sealsOf('ws_audit')) {
        expect(BigInt(seal.tx_to)).toBeLessThanOrEqual(xid);
      }
      await writer.query('COMMIT');
    } catch (err) {
      await writer.query('ROLLBACK');
      throw err;
    } finally {
      writer.release();
    }
    await sealAll();
    const total = (await sealsOf('ws_audit')).reduce((a, s) => a + s.event_count, 0);
    expect(total).toBe((await rowsOf('ws_audit')).length);
    expect(await verify('ws_audit')).toBe(true);
  });

  it('REQ-215: one sealer at a time; a second one waits for nothing and seals nothing', async () => {
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(7261215)');
      expect(await sealAuditEvents(createDb(db.pool))).toEqual({ ran: false, seals: 0, events: 0 });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('REQ-215: no role may change or delete an event; the api appends, the worker seals', async () => {
    const api = poolAs(LOGINS.api);
    const worker = poolAs(LOGINS.worker);
    const purge = poolAs(LOGINS.purge);
    const inWorkspace = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
      const c = await api.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('relay.workspace_id', 'ws_audit', true)`);
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      } finally {
        c.release();
      }
    };
    await inWorkspace((c) =>
      c.query(
        `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome)
         VALUES ('ws_audit', 'demo_token', 'api', 'runs', 'cancelled', 'success')`,
      ),
    );
    // The api can't pick a row's id, time or transaction, which would hide it from the sealer.
    for (const column of ['tx_id', 'occurred_at']) {
      const value = column === 'tx_id' ? `'1'::xid8` : `'2020-01-15'`;
      await expect(
        inWorkspace((c) =>
          c.query(
            `INSERT INTO audit_events (${column}, workspace_id, actor_type, channel, area, action, outcome)
             VALUES (${value}, 'ws_audit', 'demo_token', 'api', 'runs', 'cancelled', 'success')`,
          ),
        ),
        column,
      ).rejects.toMatchObject({ code: '42501' });
    }
    for (const stmt of [
      `UPDATE audit_events SET action = 'x'`,
      `DELETE FROM audit_events`,
      `TRUNCATE audit_events`,
      `UPDATE audit_seals SET event_count = 9`,
      `DELETE FROM audit_seals`,
    ]) {
      await expect(
        inWorkspace((c) => c.query(stmt)),
        stmt,
      ).rejects.toMatchObject({
        code: '42501',
      });
      await expect(worker.query(stmt), stmt).rejects.toMatchObject({ code: '42501' });
    }
    await expect(
      worker.query(
        `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome)
         VALUES ('ws_audit', 'system', 'system', 'runs', 'x', 'success')`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // The worker is the sealer: it reads every workspace and writes seals. Like sealAll, it
    // passes again while another test file's open transaction holds the cluster-wide xmin back.
    const workerDb = createDb(worker);
    let sealed = await sealAuditEvents(workerDb);
    for (let i = 0; i < 200 && sealed.ran && sealed.events === 0; i += 1) {
      await sleep(25);
      sealed = await sealAuditEvents(workerDb);
    }
    expect(sealed.ran).toBe(true);
    // Under the worker's workspace policies the pass still sees every workspace's events.
    expect(sealed.events).toBeGreaterThan(0);
    expect(await verify('ws_audit')).toBe(true);
    // Purge only runs retention; it can't read the trail.
    await expect(purge.query('SELECT 1 FROM audit_events LIMIT 1')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(api.query('SELECT relay_audit_drop_partitions(1)')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('REQ-215: partitions are made ahead, and retention drops only old, fully sealed months', async () => {
    const kdb = createDb(db.pool);
    expect(await ensureAuditPartitions(kdb)).toBe(0);
    const months = await db.pool.query<{ relname: string }>(
      `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'audit_events'::regclass ORDER BY 1`,
    );
    expect(months.rows.map((r) => r.relname)).toContain('audit_events_default');
    expect(months.rows.filter((r) => /^audit_events_y\d{4}m\d\d$/.test(r.relname))).toHaveLength(4);
    // Two old months, one sealed and one not.
    for (const [part, from, to] of [
      ['audit_events_y2020m01', '2020-01-01', '2020-02-01'],
      ['audit_events_y2020m02', '2020-02-01', '2020-03-01'],
    ]) {
      await db.pool.query(
        `CREATE TABLE ${String(part)} PARTITION OF audit_events FOR VALUES FROM ('${String(from)}') TO ('${String(to)}')`,
      );
    }
    await db.pool.query(
      `INSERT INTO audit_events (occurred_at, workspace_id, actor_type, channel, area, action, outcome)
       VALUES ('2020-01-15', 'ws_audit', 'system', 'cli', 'data', 'exported', 'success')`,
    );
    await sealAll();
    await db.pool.query(
      `INSERT INTO audit_events (occurred_at, workspace_id, actor_type, channel, area, action, outcome)
       VALUES ('2020-02-15', 'ws_audit', 'system', 'cli', 'data', 'exported', 'success')`,
    );
    const purge = poolAs(LOGINS.purge);
    await expect(purge.query('SELECT relay_audit_drop_partitions(0)')).rejects.toThrow(
      /keep_months/,
    );
    const dropped = await purge.query<{ name: string }>(
      'SELECT relay_audit_drop_partitions(12) AS name',
    );
    // January was sealed and goes; February's row isn't sealed yet, so February stays.
    expect(dropped.rows.map((r) => r.name)).toEqual(['audit_events_y2020m01']);
    await sealAll();
    const again = await purge.query<{ name: string }>(
      'SELECT relay_audit_drop_partitions(12) AS name',
    );
    expect(again.rows.map((r) => r.name)).toEqual(['audit_events_y2020m02']);
    // The seals stay, so the retired range is still on record.
    const kept = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_seals WHERE workspace_id = 'ws_audit'`,
    );
    expect(kept.rows[0]?.n).toBeGreaterThan(0);
  });

  it('REQ-215: partitions are UTC months whatever the session time zone', async () => {
    const c = await db.pool.connect();
    try {
      await c.query(`SET TIME ZONE 'Europe/Berlin'`);
      await c.query('SELECT relay_audit_ensure_partitions(6)');
      await c.query(`SET TIME ZONE 'America/Los_Angeles'`);
      await c.query('SELECT relay_audit_ensure_partitions(8)');
    } finally {
      await c.query('RESET TIME ZONE');
      c.release();
    }
    // Bounds rendered in UTC, so a month that starts at UTC midnight reads 00:00:00+00.
    const bounds = await db.pool.query<{ bound: string }>(
      `SELECT format('FROM (%L) TO (%L)',
                to_char(lower_t AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS+00'),
                to_char(upper_t AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS+00')) AS bound
       FROM (
         SELECT (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz AS lower_t,
                (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \\(''([^'']+)''\\)'))[1]::timestamptz AS upper_t
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = 'audit_events'::regclass AND c.relname ~ '^audit_events_y'
       ) b`,
    );
    expect(bounds.rows.length).toBeGreaterThanOrEqual(9);
    for (const { bound } of bounds.rows) {
      expect(bound).toMatch(
        /FROM \('\d{4}-\d\d-01 00:00:00\+00'\) TO \('\d{4}-\d\d-01 00:00:00\+00'\)/,
      );
    }
  });

  it('REQ-215: a pass stops at a transaction boundary past the batch cap and the next one goes on', async () => {
    // Its own workspace: the retention test above retired ws_audit's oldest rows.
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_batch', 'org_default', 'Batch')`,
    );
    const big = await db.pool.connect();
    try {
      // One transaction over the cap is never split: it is sealed whole.
      await big.query('BEGIN');
      await big.query(
        `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome)
         SELECT 'ws_batch', 'system', 'system', 'data', 'exported', 'success'
         FROM generate_series(1, $1::int)`,
        [SEAL_BATCH_MAX + 5],
      );
      await big.query('COMMIT');
    } catch (err) {
      await big.query('ROLLBACK');
      throw err;
    } finally {
      big.release();
    }
    await createAuditRepository(createDb(db.pool), { workspaceId: 'ws_batch' }).append(event());
    await sealAll();
    expect(await verify('ws_batch')).toBe(true);
    const seals = await sealsOf('ws_batch');
    // The big transaction is one batch on its own, the small one the next.
    expect(seals.map((x) => x.event_count)).toEqual([SEAL_BATCH_MAX + 5, 1]);
    const total = seals.reduce((a, x) => a + x.event_count, 0);
    expect(total).toBe((await rowsOf('ws_batch')).length);
  }, 60_000);
});

describe('once-only audit rows (REQ-423)', () => {
  const target = {
    action: 'ai_gateway_key_revoked',
    targetType: 'ai_gateway_key',
    targetId: `ext_once_${suffix}`,
  } as const;
  const revokeRow = (): NewAuditEvent =>
    event({ area: 'platform', ...target, summary: { label: 'Support bot' } });

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name)
       VALUES ('ws_once', 'org_default', 'Once'), ('ws_once_other', 'org_default', 'Other')`,
    );
  });

  it('REQ-423: a second transaction on the same target waits for the first, then finds its row', async () => {
    const api = createDb(poolAs(LOGINS.api));
    // Waits until some advisory lock is held (granted) or waited for (not granted); false on timeout.
    const advisory = async (granted: boolean): Promise<boolean> => {
      for (let i = 0; i < 300; i += 1) {
        const res = await db.pool.query(
          `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted = $1
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          [granted],
        );
        if ((res.rowCount ?? 0) > 0) return true;
        await sleep(10);
      }
      return false;
    };
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const first = withWorkspace(api, 'ws_once', async (trx) => {
      const kept = await createAuditOnceRepository(trx, { workspaceId: 'ws_once' }).lockKept(
        target,
      );
      await held;
      if (!kept) await createAuditRepository(trx, { workspaceId: 'ws_once' }).append(revokeRow());
      return kept;
    });
    // The first holds its lock before the second asks for it.
    expect(await advisory(true)).toBe(true);
    const second = withWorkspace(api, 'ws_once', async (trx) => {
      const kept = await createAuditOnceRepository(trx, { workspaceId: 'ws_once' }).lockKept(
        target,
      );
      if (!kept) await createAuditRepository(trx, { workspaceId: 'ws_once' }).append(revokeRow());
      return kept;
    });
    expect(await advisory(false)).toBe(true);
    release();
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    const rows = await db.pool.query(
      `SELECT 1 FROM audit_events WHERE workspace_id = 'ws_once' AND target_id = $1`,
      [target.targetId],
    );
    expect(rows.rowCount).toBe(1);
  });

  it('REQ-423: a row kept long before today is found, and another workspace’s row is not', async () => {
    const api = createDb(poolAs(LOGINS.api));
    const old = `ext_old_${suffix}`;
    // The owner backdates a row, as months of retention would leave it; the api can't set the time.
    await db.pool.query(
      `INSERT INTO audit_events (occurred_at, workspace_id, actor_type, channel, area, action,
         target_type, target_id, outcome)
       VALUES ('2025-01-15', 'ws_once', 'system', 'system', 'platform', 'ai_gateway_key_revoked',
         'ai_gateway_key', $1, 'success'),
         (now(), 'ws_once_other', 'system', 'system', 'platform', 'ai_gateway_key_revoked',
         'ai_gateway_key', $2, 'success')`,
      [old, `ext_elsewhere_${suffix}`],
    );
    const lockKept = (workspaceId: string, targetId: string) =>
      withWorkspace(api, workspaceId, (trx) =>
        createAuditOnceRepository(trx, { workspaceId }).lockKept({ ...target, targetId }),
      );
    expect(await lockKept('ws_once', old)).toBe(true);
    expect(await lockKept('ws_once', `ext_elsewhere_${suffix}`)).toBe(false);
    expect(await lockKept('ws_once_other', `ext_elsewhere_${suffix}`)).toBe(true);
  });
});
