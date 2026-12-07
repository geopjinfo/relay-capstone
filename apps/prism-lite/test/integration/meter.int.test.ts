import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createMeterRepository,
  type MeterRepository,
} from '../../src/repositories/meter-repository.js';
import type { Admission } from '../../src/services/ports.js';
import { awayFromMinuteEdge, createPrismDb, usage, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let meter: MeterRepository;

beforeAll(async () => {
  db = await createPrismDb();
  meter = createMeterRepository(db.wide);
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const admitMany = (
  key: Parameters<MeterRepository['admit']>[0]['key'],
  n: number,
  holdMicros: bigint,
  // An hour, so holds from other tests never expire into a sweeper test's counts.
  holdForMs = 3_600_000,
): Promise<Admission[]> =>
  Promise.all(
    Array.from({ length: n }, () =>
      meter.admit({ key, reservationId: randomUUID(), holdMicros, holdForMs }),
    ),
  );

async function count(sql: string, params: unknown[]): Promise<number> {
  const res = await db.pool.query<{ n: number }>(sql, params);
  return res.rows[0]?.n ?? -1;
}

describe('budget reservation', () => {
  it('REQ-123: 50 parallel reservations never over-admit', async () => {
    // Room for exactly 7 holds of 1000, and 999 micros to spare.
    const key = await db.seedKey(`pk_${randomUUID()}`, { monthlyBudgetMicros: 7_999n });
    const results = await admitMany(key, 50, 1_000n);
    const admitted = results.filter((r) => r.kind === 'admitted');
    expect(admitted).toHaveLength(7);
    expect(results.filter((r) => r.kind === 'budget_exhausted')).toHaveLength(43);
    const u = await usage(db.pool, key.id);
    expect(u).toEqual({ spent: 0n, reserved: 7_000n });
    const held = await count(
      "SELECT count(*)::int AS n FROM prism.reservations WHERE key_id = $1 AND status = 'held'",
      [key.id],
    );
    expect(held).toBe(7);
  }, 30_000);

  it('REQ-123: settling frees room, so later calls fit again', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`, { monthlyBudgetMicros: 2_000n });
    const first = await admitMany(key, 2, 1_000n);
    expect((await admitMany(key, 1, 1_000n))[0]?.kind).toBe('budget_exhausted');
    const [a] = first;
    if (a?.kind !== 'admitted') throw new Error('not admitted');
    expect(await meter.settle(a.reservationId, 300n)).toBe(true);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 300n, reserved: 1_000n });
    expect((await admitMany(key, 1, 700n))[0]?.kind).toBe('admitted');
  });

  it('REQ-129: a settle charges the real cost capped at the hold, and only once', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`);
    const id = randomUUID();
    await meter.admit({ key, reservationId: id, holdMicros: 500n, holdForMs: 60_000 });
    expect(await meter.settle(id, 9_999n)).toBe(true);
    expect(await meter.settle(id, 9_999n)).toBe(false);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 500n, reserved: 0n });
    expect(await meter.settle(randomUUID(), 1n)).toBe(false);
  });

  it('REQ-411: charges workspace provider usage in full and refuses later holds over budget', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`, {
      workspaceId: 'ws_provider',
      monthlyBudgetMicros: 600n,
    });
    const [admission] = await admitMany(key, 1, 100n);
    if (admission?.kind !== 'admitted') throw new Error('provider hold refused');
    expect(await meter.settle(admission.reservationId, 700n, true)).toBe(true);
    expect(await meter.settle(admission.reservationId, 700n, true)).toBe(false);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 700n, reserved: 0n });
    expect((await admitMany(key, 1, 0n))[0]?.kind).toBe('budget_exhausted');
  });

  it('REQ-411: posts a known provider cost once even if the sweeper released its hold', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`, { workspaceId: 'ws_provider' });
    const [admission] = await admitMany(key, 1, 100n);
    if (admission?.kind !== 'admitted') throw new Error('provider hold refused');
    const id = admission.reservationId;
    await db.pool.query(
      "UPDATE prism.reservations SET expires_at = now() - interval '1 second' WHERE id = $1",
      [id],
    );
    await meter.sweep(10);
    expect(await meter.reservationStatus(id)).toBe('expired');
    expect(await usage(db.pool, key.id)).toEqual({ spent: 0n, reserved: 0n });
    expect(await meter.settle(id, 125n, true)).toBe(true);
    expect(await meter.settle(id, 125n, true)).toBe(false);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 125n, reserved: 0n });
  });

  it('REQ-529: a reservation reports where it ended up, so a lost settle reply can be told apart', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`);
    const [held, settled] = [randomUUID(), randomUUID()];
    for (const id of [held, settled]) {
      await meter.admit({ key, reservationId: id, holdMicros: 100n, holdForMs: 60_000 });
    }
    expect(await meter.settle(settled, 40n)).toBe(true);
    expect(await meter.reservationStatus(held)).toBe('held');
    expect(await meter.reservationStatus(settled)).toBe('settled');
    expect(await meter.reservationStatus(randomUUID())).toBeUndefined();
  });

  it('REQ-123: a disabled key reserves nothing', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`, { enabled: false });
    expect((await admitMany(key, 1, 1n))[0]?.kind).toBe('budget_exhausted');
  });

  it('REQ-123: a zero hold fits a zero budget; one micro does not', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`, { monthlyBudgetMicros: 0n });
    expect((await admitMany(key, 1, 0n))[0]?.kind).toBe('admitted');
    expect((await admitMany(key, 1, 1n))[0]?.kind).toBe('budget_exhausted');
  });

  it('REQ-129: the month row is the current UTC month', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`);
    await admitMany(key, 1, 1n);
    const res = await db.pool.query<{ month: string }>(
      'SELECT month::text AS month FROM prism.usage WHERE key_id = $1',
      [key.id],
    );
    const now = new Date();
    const expected = `${String(now.getUTCFullYear())}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
    expect(res.rows[0]?.month).toBe(expected);
  });
});

describe('rate limit', () => {
  it('REQ-124: RPM holds under 50 parallel calls', async () => {
    await awayFromMinuteEdge();
    const key = await db.seedKey(`pk_${randomUUID()}`, { rpmLimit: 10 });
    const results = await admitMany(key, 50, 1n);
    expect(results.filter((r) => r.kind === 'admitted')).toHaveLength(10);
    const limited = results.filter((r) => r.kind === 'rate_limited');
    expect(limited).toHaveLength(40);
    for (const r of limited) {
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
    const counted = await count(
      'SELECT coalesce(sum(count), 0)::int AS n FROM prism.rate WHERE key_id = $1',
      [key.id],
    );
    expect(counted).toBe(10);
  }, 70_000);

  it('REQ-124: a call refused on budget does not use up the rate limit', async () => {
    await awayFromMinuteEdge();
    const key = await db.seedKey(`pk_${randomUUID()}`, { rpmLimit: 2, monthlyBudgetMicros: 0n });
    const refused = await admitMany(key, 5, 1n);
    expect(refused.every((r) => r.kind === 'budget_exhausted')).toBe(true);
    const counted = await count(
      'SELECT coalesce(sum(count), 0)::int AS n FROM prism.rate WHERE key_id = $1',
      [key.id],
    );
    expect(counted).toBe(0);
    expect((await admitMany(key, 3, 0n)).map((r) => r.kind)).toEqual(
      expect.arrayContaining(['admitted', 'admitted', 'rate_limited']),
    );
  }, 70_000);
});

describe('sweeper', () => {
  it('REQ-129: expires a dead hold, releases it, and a late settle changes nothing', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`, { monthlyBudgetMicros: 1_000n });
    const dead = randomUUID();
    const live = randomUUID();
    await meter.admit({ key, reservationId: dead, holdMicros: 600n, holdForMs: 1 });
    await meter.admit({ key, reservationId: live, holdMicros: 400n, holdForMs: 3_600_000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(await meter.sweep(100)).toBe(1);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 0n, reserved: 400n });
    expect(await meter.settle(dead, 600n)).toBe(false);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 0n, reserved: 400n });
    const status = await db.pool.query<{ status: string }>(
      'SELECT status FROM prism.reservations WHERE id = $1',
      [dead],
    );
    expect(status.rows[0]?.status).toBe('expired');
    // The live hold is untouched and still settles.
    expect(await meter.settle(live, 100n)).toBe(true);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 100n, reserved: 0n });
    expect(await meter.sweep(100)).toBe(0);
  });

  it('REQ-129: sweeps in batches across keys', async () => {
    const a = await db.seedKey(`pk_${randomUUID()}`);
    const b = await db.seedKey(`pk_${randomUUID()}`);
    await admitMany(a, 3, 10n, 1);
    await admitMany(b, 2, 10n, 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(await meter.sweep(4)).toBe(4);
    expect(await meter.sweep(4)).toBe(1);
    expect(await usage(db.pool, a.id)).toEqual({ spent: 0n, reserved: 0n });
    expect(await usage(db.pool, b.id)).toEqual({ spent: 0n, reserved: 0n });
  });

  it('REQ-596: the hold sweeper leaves rate rows for the retention job', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`);
    await db.pool.query(
      "INSERT INTO prism.rate (key_id, minute, count) VALUES ($1, date_trunc('minute', now()) - interval '1 hour', 5)",
      [key.id],
    );
    await admitMany(key, 1, 1n);
    await meter.sweep(100);
    const left = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM prism.rate WHERE key_id = $1',
      [key.id],
    );
    expect(left.rows[0]?.n).toBe(2);
  });

  it('REQ-129: a second sweeper backs off while one holds the lock', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('prism-sweeper'))");
      const key = await db.seedKey(`pk_${randomUUID()}`);
      await admitMany(key, 1, 10n, 1);
      await new Promise((r) => setTimeout(r, 20));
      expect(await meter.sweep(100)).toBe(0);
      await client.query('ROLLBACK');
      expect(await meter.sweep(100)).toBe(1);
    } finally {
      client.release();
    }
  });

  it('REQ-129: a settle racing the sweeper wins exactly once', async () => {
    const key = await db.seedKey(`pk_${randomUUID()}`);
    const ids = Array.from({ length: 20 }, () => randomUUID());
    await Promise.all(
      ids.map((id) => meter.admit({ key, reservationId: id, holdMicros: 50n, holdForMs: 1 })),
    );
    await new Promise((r) => setTimeout(r, 20));
    const [settled, swept] = await Promise.all([
      Promise.all(ids.map((id) => meter.settle(id, 50n))),
      meter.sweep(100),
    ]);
    const wins = settled.filter(Boolean).length;
    expect(wins + swept).toBe(20);
    expect(await usage(db.pool, key.id)).toEqual({ spent: BigInt(wins) * 50n, reserved: 0n });
  });
});
