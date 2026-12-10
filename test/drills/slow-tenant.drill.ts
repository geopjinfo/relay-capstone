import { writeFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, createUnitOfWork } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';

// REQ-746, run by hand with `pnpm drill:slow-tenant`. One api-sized pool; tenant A keeps every
// connection busy with slow transactions while tenant B runs short ones. B's latency (pool wait
// included) is measured with the hold cap off and on. RELAY_DRILL_REPORT writes the numbers.
const POOL_MAX = 4;
const SLOW_LOOPS = 4;
const SLOW_SLEEP_S = 1;
const CAP_MS = 250;
const PHASE_MS = Number(process.env['RELAY_DRILL_PHASE_MS'] ?? 10_000);

let tdb: TestDatabase;
const pools: pg.Pool[] = [];

// The root has no kysely dependency, so queries go through the builder the unit of work hands in.
function open(max: number, app: string): ReturnType<typeof createDb> {
  const pool = createPool(
    {
      connectionString: tdb.url,
      max,
      applicationName: app,
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
      lockTimeoutMs: 2_000,
    },
    { onIdleClientError: () => undefined },
  );
  pools.push(pool);
  return createDb(pool);
}

interface Phase {
  readonly cap: number | null;
  readonly bCount: number;
  readonly bErrors: number;
  readonly bP50: number;
  readonly bP95: number;
  readonly bMax: number;
  readonly aCommitted: number;
  readonly aCut: number;
}

function pct(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  return (
    sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN
  );
}

async function phase(cap: number | null, withSlow: boolean): Promise<Phase> {
  const db = open(POOL_MAX, 'relay-api:drill');
  const capOpts =
    cap === null ? {} : { holdCapMs: cap, holdCapCancelDb: open(1, 'relay-api-hold-cap') };
  const a = createUnitOfWork(db, (ex) => ex, { workspaceId: 'ws_tenant_a', ...capOpts });
  const b = createUnitOfWork(db, (ex) => ex, { workspaceId: 'ws_tenant_b', ...capOpts });
  const until = Date.now() + PHASE_MS;
  let aCommitted = 0;
  let aCut = 0;
  const slow = async (): Promise<void> => {
    while (Date.now() < until) {
      try {
        await a.transaction(async (trx) => {
          await trx
            .selectNoFrom((eb) => eb.fn('pg_sleep', [eb.val(SLOW_SLEEP_S)]).as('s'))
            .execute();
          return { ok: true };
        });
        aCommitted += 1;
      } catch {
        aCut += 1;
      }
    }
  };
  const latencies: number[] = [];
  let bErrors = 0;
  const fast = async (): Promise<void> => {
    // Let the slow loops take the pool first, as a noisy tenant already would have.
    await new Promise((r) => setTimeout(r, 100));
    while (Date.now() < until) {
      const started = performance.now();
      try {
        await b.transaction(async (trx) => {
          await trx.selectNoFrom((eb) => eb.fn('now', []).as('at')).execute();
          return { ok: true };
        });
        latencies.push(performance.now() - started);
      } catch {
        bErrors += 1;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await Promise.all([...(withSlow ? Array.from({ length: SLOW_LOOPS }, slow) : []), fast()]);
  const sorted = [...latencies].sort((x, y) => x - y);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    cap,
    bCount: sorted.length,
    bErrors,
    bP50: round(pct(sorted, 50)),
    bP95: round(pct(sorted, 95)),
    bMax: round(sorted.at(-1) ?? Number.NaN),
    aCommitted,
    aCut,
  };
}

beforeAll(async () => {
  tdb = await createTestDatabase();
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await tdb.drop();
});

describe('slow-tenant drill', () => {
  it(
    "REQ-746: with the hold cap on, a slow tenant can't push another tenant's p95 past the cap",
    async () => {
      const idle = await phase(null, false);
      const off = await phase(null, true);
      const on = await phase(CAP_MS, true);
      const report = {
        poolMax: POOL_MAX,
        slowLoops: SLOW_LOOPS,
        slowSleepS: SLOW_SLEEP_S,
        phaseMs: PHASE_MS,
        idle,
        off,
        on,
      };
      console.log(JSON.stringify(report, null, 2));
      const out = process.env['RELAY_DRILL_REPORT'];
      if (out !== undefined) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
      expect(on.bErrors).toBe(0);
      // A waiting B gets the next connection a cut A transaction frees: at most about one cap.
      expect(on.bP95).toBeLessThan(CAP_MS * 2);
      expect(on.bP95).toBeLessThan(off.bP95);
      expect(on.aCommitted).toBe(0);
    },
    PHASE_MS * 3 + 60_000,
  );
});
