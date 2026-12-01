import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuditReadRepository,
  createAuditRepository,
  createDb,
  ensureAuditPartitions,
  sealAuditEvents,
  toAuditPageKey,
  type AuditFilter,
  type AuditPageKey,
  type NewAuditEvent,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const WS = 'ws_read';
let db: TestDatabase;
let n = 0;

function event(over: Partial<NewAuditEvent> = {}): NewAuditEvent {
  n += 1;
  return {
    actorType: 'user',
    actorId: 'usr_reader',
    channel: 'console',
    area: 'workflows',
    action: 'published',
    targetType: 'workflow',
    targetId: `wf_read_${String(n)}`,
    outcome: 'success',
    summary: { after: { status: 'published' } },
    requestId: `req-read-${String(n)}`,
    traceId: null,
    ...over,
  };
}

const writer = () => createAuditRepository(createDb(db.pool), { workspaceId: WS });
const reader = () => createAuditReadRepository(createDb(db.pool), { workspaceId: WS });

/** Seals until every committed row is in a batch; another file's open transaction can delay it. */
async function sealAll(): Promise<void> {
  const kdb = createDb(db.pool);
  for (let i = 0; i < 200; i += 1) {
    await sealAuditEvents(kdb);
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
       WHERE tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals
                        WHERE audit_seals.workspace_id = audit_events.workspace_id)`,
    );
    if (left.rows[0]?.n === 0) return;
    await sleep(25);
  }
  throw new Error('audit rows stayed unsealed');
}

/** A row at a chosen time, as only the owner can write one: the api can't set occurred_at. */
async function at(when: string, action: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO audit_events (occurred_at, workspace_id, actor_type, actor_id, channel, area,
       action, target_type, target_id, outcome, summary)
     VALUES ($1, $2, 'system', NULL, 'cli', 'platform', $3, NULL, NULL, 'success', '{}')`,
    [when, WS, action],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('${WS}', 'org_default', 'Reader')`,
  );
});
afterAll(async () => {
  await db.drop();
});

/** SQL for the lower bound of the oldest monthly audit partition still attached. */
const OLDEST_KEPT_MONTH = `(SELECT regexp_replace(min(c.relname),
      '^audit_events_y([0-9]{4})m([0-9]{2})$', '\\1-\\2-01T00:00:00Z')::timestamptz
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
   WHERE i.inhparent = 'audit_events'::regclass AND c.relname ~ '^audit_events_y[0-9]{4}m[0-9]{2}$')`;

describe('audit reader', () => {
  it('REQ-215b: verify on a workspace with no events is empty, and unsealed events are pending', async () => {
    expect(await reader().verify({}, 1000)).toMatchObject({
      status: 'empty',
      eventsUnsealed: 0,
      broken: null,
    });
    await writer().append(event());
    const pending = await reader().verify({}, 1000);
    expect(pending).toMatchObject({ status: 'pending', eventsUnsealed: 1, sealsChecked: 0 });
    const [row] = (await reader().page({}, 10)).events;
    expect(row?.sealed).toBe(false);
    await sealAll();
    expect((await reader().page({}, 10)).events[0]?.sealed).toBe(true);
  });

  it('REQ-215b: a page is newest first, the cursor walks it without repeats, and filters combine', async () => {
    const w = writer();
    await w.append(event({ action: 'created', targetId: 'wf_pick' }));
    await w.append(event({ actorType: 'api_key', actorId: 'key_reader', channel: 'api' }));
    await w.append(event({ area: 'runs', action: 'triggered', targetType: 'run' }));
    await w.append(event({ actorType: 'system', actorId: null, channel: 'cli', area: 'members' }));
    const seen: string[] = [];
    let after: AuditPageKey | undefined;
    for (;;) {
      const page = await reader().page({}, 2, after);
      seen.push(...page.events.map((e) => e.id));
      if (page.next === null) break;
      after = page.next;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen.map(BigInt)).toEqual([...seen.map(BigInt)].sort((a, b) => (a < b ? 1 : -1)));

    const one = async (f: AuditFilter) =>
      (await reader().page(f, 50)).events.map((e) => [e.action, e.targetId]);
    expect(await one({ targetId: 'wf_pick' })).toEqual([['created', 'wf_pick']]);
    expect(
      (await reader().page({ actorType: 'api_key', actorId: 'key_reader' }, 50)).events,
    ).toHaveLength(1);
    expect((await reader().page({ channel: 'cli', area: 'members' }, 50)).events).toHaveLength(1);
    expect((await reader().page({ area: 'runs', action: 'published' }, 50)).events).toEqual([]);
    expect((await reader().page({ outcome: 'denied' }, 50)).events).toEqual([]);
    // Another workspace's rows never show.
    await createAuditRepository(createDb(db.pool)).append(event({ targetId: 'wf_elsewhere' }));
    expect(await one({ targetId: 'wf_elsewhere' })).toEqual([]);
  });

  it('REQ-215b: time bounds are from inclusive, to exclusive, to the microsecond', async () => {
    await at('2026-01-10T00:00:00.000001Z', 'jan_a');
    await at('2026-01-20T12:00:00Z', 'jan_b');
    await at('2026-02-01T00:00:00Z', 'feb');
    const actions = async (from?: string, to?: string) =>
      (
        await reader().page(
          { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) },
          50,
        )
      ).events
        .map((e) => e.action)
        .filter((a) => ['jan_a', 'jan_b', 'feb'].includes(a));
    expect(await actions('2026-01-10T00:00:00.000001Z', '2026-02-01T00:00:00Z')).toEqual([
      'jan_b',
      'jan_a',
    ]);
    expect(await actions('2026-01-10T00:00:00.000002Z')).toEqual(['feb', 'jan_b']);
    const [ev] = (
      await reader().page({ from: '2026-02-01T00:00:00Z', to: '2026-02-02T00:00:00Z' }, 1)
    ).events;
    expect(ev?.occurredAt).toBe('2026-02-01T00:00:00.000000Z');
  });

  it('REQ-215b: export answers every match, or too_many past the cap', async () => {
    const rows = await reader().export({ area: 'platform' }, 3);
    expect(rows).not.toBe('too_many');
    expect(await reader().export({ area: 'platform' }, 2)).toBe('too_many');
  });

  it('REQ-215b: verify rehashes the range’s seals, names the first broken one, and caps its work', async () => {
    await sealAll();
    const ok = await reader().verify({}, 100_000);
    expect(ok).toMatchObject({ status: 'verified', eventsUnsealed: 0, broken: null, firstSeq: 1 });
    if (ok === 'too_many') throw new Error('unexpected');
    expect(ok.eventsChecked).toBeGreaterThanOrEqual(8);
    expect(ok.sealsChecked).toBeGreaterThanOrEqual(2);

    // A narrower range checks only the seals over its own rows.
    const jan = await reader().verify(
      { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' },
      100_000,
    );
    expect(jan).toMatchObject({ status: 'verified' });
    expect(await reader().verify({}, 1)).toBe('too_many');

    // Owner-only tampering, which no role can do, is caught at the seal holding the row.
    const target = await db.pool.query<{ id: string; seq: string }>(
      `SELECT e.id::text AS id, s.seq::text AS seq FROM audit_events e
         JOIN audit_seals s ON s.workspace_id = e.workspace_id
          AND e.tx_id >= s.tx_from AND e.tx_id < s.tx_to
        WHERE e.workspace_id = $1 AND e.action = 'jan_b'`,
      [WS],
    );
    const { id, seq } = target.rows[0] ?? { id: '0', seq: '0' };
    await db.pool.query(`UPDATE audit_events SET action = 'jan_x' WHERE id = $1`, [id]);
    expect(await reader().verify({}, 100_000)).toMatchObject({
      status: 'broken',
      broken: { seq: Number(seq), reason: 'hash_mismatch' },
    });
    await db.pool.query(`UPDATE audit_events SET action = 'jan_b' WHERE id = $1`, [id]);
    expect(await reader().verify({}, 100_000)).toMatchObject({ status: 'verified' });

    // A row added inside a sealed range is a count mismatch.
    const extra = await db.pool.query<{ tx: string }>(
      `SELECT tx_id::text AS tx FROM audit_events WHERE id = $1`,
      [id],
    );
    await db.pool.query(
      `INSERT INTO audit_events (tx_id, workspace_id, actor_type, channel, area, action, outcome, summary)
       VALUES ($1::xid8, $2, 'system', 'cli', 'platform', 'slipped_in', 'success', '{}')`,
      [extra.rows[0]?.tx, WS],
    );
    expect(await reader().verify({}, 100_000)).toMatchObject({
      status: 'broken',
      broken: { seq: Number(seq), reason: 'count_mismatch' },
    });
    await db.pool.query(`DELETE FROM audit_events WHERE action = 'slipped_in'`);

    // A deleted row is missing, even when the range asked about is elsewhere.
    await db.pool.query(`DELETE FROM audit_events WHERE id = $1`, [id]);
    expect(await reader().verify({ from: '2026-01-10T00:00:00Z' }, 100_000)).toMatchObject({
      status: 'broken',
      broken: { seq: Number(seq), reason: 'rows_missing' },
    });
  });

  it('REQ-215b: a range whose rows were all deleted is still checked, through the seals written in it', async () => {
    const t0 =
      (
        await db.pool.query<{ t: string }>(
          `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`,
        )
      ).rows[0]?.t ?? '';
    await writer().append(event({ action: 'gone_a' }));
    await writer().append(event({ action: 'gone_b' }));
    await sealAll();
    expect(await reader().verify({ from: t0 }, 100_000)).toMatchObject({ status: 'verified' });
    await db.pool.query(`DELETE FROM audit_events WHERE action IN ('gone_a', 'gone_b')`);
    expect(await reader().verify({ from: t0 }, 100_000)).toMatchObject({
      status: 'broken',
      broken: { reason: 'rows_missing' },
    });
  });

  it('REQ-215b: a removed seal is a chain gap, so the chain can’t pass as a shorter one', async () => {
    const seals = await db.pool.query<{ seq: string }>(
      `SELECT seq::text AS seq FROM audit_seals WHERE workspace_id = $1 ORDER BY seq`,
      [WS],
    );
    expect(seals.rows.length).toBeGreaterThanOrEqual(2);
    await db.pool.query(`DELETE FROM audit_seals WHERE workspace_id = $1 AND seq = 1`, [WS]);
    expect(await reader().verify({}, 100_000)).toMatchObject({
      status: 'broken',
      broken: { seq: 1, reason: 'chain_gap' },
    });
  });

  it('REQ-215b: a cursor key must look like one the api issued', () => {
    expect(toAuditPageKey('2026-01-20T12:00:00.000000Z', '42')).toEqual({
      occurredAt: '2026-01-20T12:00:00.000000Z',
      id: '42',
    });
    for (const [t, id] of [
      ['2026-02-30T00:00:00.000000Z', '1'],
      ['2026-01-20T24:00:00.000000Z', '1'],
      ['0000-01-01T00:00:00.000000Z', '1'],
      ['2026-01-20T12:00:00Z', '1'],
      ['2026-01-20T12:00:00.000000Z', '0'],
      ['2026-01-20T12:00:00.000000Z', '-1'],
      ['2026-01-20T12:00:00.000000Z', '9223372036854775808'],
    ] as const)
      expect(toAuditPageKey(t, id), `${t} ${id}`).toBeNull();
  });
});

describe('audit reader after retention', () => {
  let old: TestDatabase;
  afterAll(async () => {
    await old.drop();
  });

  it('REQ-215b: leading seals that lost rows to retention are retired, not broken; a later loss still is', async () => {
    old = await createTestDatabase();
    const kdb = createDb(old.pool);
    // This month's partition first, so the rows below land in it and it is the oldest kept.
    await ensureAuditPartitions(kdb);
    const w = createAuditRepository(kdb);
    const r = createAuditReadRepository(kdb);
    const sealNow = async () => {
      for (let i = 0; i < 200; i += 1) {
        await sealAuditEvents(kdb);
        const left = await old.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit_events
            WHERE tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals)`,
        );
        if (left.rows[0]?.n === 0) return;
        await sleep(25);
      }
      throw new Error('audit rows stayed unsealed');
    };
    await w.append(event({ action: 'old_month' }));
    await sealNow();
    // One transaction, one tx_id: a seal can't split them, so they are always seal 2.
    await kdb.transaction().execute(async (trx) => {
      const t = createAuditRepository(trx);
      await t.append(event({ action: 'kept_a' }));
      await t.append(event({ action: 'kept_b' }));
    });
    await sealNow();
    expect(await r.verify({}, 100_000)).toMatchObject({ status: 'verified', sealsRetired: 0 });

    // As if seal 1 were written last month and its month's partition then dropped.
    await old.pool.query(
      `UPDATE audit_seals SET sealed_at = now() - interval '40 days' WHERE seq = 1`,
    );
    await old.pool.query(`DELETE FROM audit_events WHERE action = 'old_month'`);
    // kept_a and kept_b share a seal unless a transaction elsewhere on the server held the
    // sealer's watermark between them; either way the kept range is seals 2 to the last.
    const seals = await old.pool.query<{ last: number; kept_b: number }>(
      `SELECT max(s.seq)::int AS last,
              (SELECT s2.seq FROM audit_seals s2, audit_events e
                WHERE e.action = 'kept_b' AND e.tx_id >= s2.tx_from AND e.tx_id < s2.tx_to)::int AS kept_b
         FROM audit_seals s`,
    );
    const last = seals.rows[0]?.last ?? 0;
    const after = await r.verify({}, 100_000);
    expect(after).toMatchObject({
      status: 'verified',
      sealsRetired: 1,
      sealsChecked: last - 1,
      firstSeq: 1,
      lastSeq: last,
    });

    // A loss in a seal written inside the kept range is still a break, even in the first day of
    // the oldest kept month, when its own first row is still there: retention takes the oldest.
    await old.pool.query(
      `UPDATE audit_seals SET sealed_at = ${OLDEST_KEPT_MONTH} + interval '1 hour' WHERE seq = 2`,
    );
    await old.pool.query(`DELETE FROM audit_events WHERE action = 'kept_b'`);
    expect(await r.verify({}, 100_000)).toMatchObject({
      status: 'broken',
      sealsRetired: 1,
      broken: { seq: seals.rows[0]?.kept_b, reason: 'rows_missing' },
    });
  });
});

describe('audit reader in the first day of its first month', () => {
  let fresh: TestDatabase;
  afterAll(async () => {
    await fresh.drop();
  });

  it('REQ-215b: with no older month, seals written early in the oldest kept month are not retired', async () => {
    fresh = await createTestDatabase();
    const kdb = createDb(fresh.pool);
    await ensureAuditPartitions(kdb);
    const w = createAuditRepository(kdb);
    await w.append(event({ action: 'early_a' }));
    await w.append(event({ action: 'early_b' }));
    for (let i = 0; i < 200; i += 1) {
      await sealAuditEvents(kdb);
      const left = await fresh.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_events
          WHERE tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals)`,
      );
      if (left.rows[0]?.n === 0) break;
      await sleep(25);
    }
    // As on the 1st of the month: every seal is within a day of the oldest kept month's start.
    await fresh.pool.query(
      `UPDATE audit_seals SET sealed_at = ${OLDEST_KEPT_MONTH} + interval '1 hour'`,
    );
    await fresh.pool.query(`DELETE FROM audit_events WHERE action IN ('early_a', 'early_b')`);
    expect(await createAuditReadRepository(kdb).verify({}, 100_000)).toMatchObject({
      status: 'broken',
      sealsRetired: 0,
      broken: { reason: 'rows_missing' },
    });
  });
});

describe('audit reader across a dropped month boundary', () => {
  let edge: TestDatabase;
  afterAll(async () => {
    await edge.drop();
  });

  it('REQ-215b: a leading seal that lost only its oldest rows to retention is retired', async () => {
    edge = await createTestDatabase();
    const kdb = createDb(edge.pool);
    await ensureAuditPartitions(kdb);
    const w = createAuditRepository(kdb);
    const sealNow = async () => {
      for (let i = 0; i < 200; i += 1) {
        await sealAuditEvents(kdb);
        const left = await edge.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit_events
            WHERE tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals)`,
        );
        if (left.rows[0]?.n === 0) return;
        await sleep(25);
      }
      throw new Error('audit rows stayed unsealed');
    };
    await w.append(event({ action: 'last_month' }));
    await sealNow();
    // Seal 2 spans midnight: its first row was in the dropped month, its second is kept.
    // One transaction, one tx_id: a seal can't split them, so they are always seal 2.
    await kdb.transaction().execute(async (trx) => {
      const t = createAuditRepository(trx);
      await t.append(event({ action: 'span_old' }));
      await t.append(event({ action: 'span_new' }));
    });
    await sealNow();
    await edge.pool.query(
      `UPDATE audit_seals SET sealed_at = now() - interval '40 days' WHERE seq = 1`,
    );
    await edge.pool.query(
      `UPDATE audit_seals SET sealed_at = ${OLDEST_KEPT_MONTH} + interval '1 hour' WHERE seq = 2`,
    );
    await edge.pool.query(`DELETE FROM audit_events WHERE action IN ('last_month', 'span_old')`);
    expect(await createAuditReadRepository(kdb).verify({}, 100_000)).toMatchObject({
      status: 'verified',
      sealsRetired: 2,
      sealsChecked: 0,
    });
  });
});
