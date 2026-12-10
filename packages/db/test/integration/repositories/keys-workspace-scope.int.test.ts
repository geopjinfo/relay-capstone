import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type ClaimContended,
  type ClaimOutcome,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-744 (D-2024): concurrency and throttle keys (REQ-264, REQ-266) belong to a workspace, so
// two tenants that pick the same key name never share its limit or its window.
let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
const wfs = new Map<string, string>();
const WORKSPACES = ['ws_keys_a', 'ws_keys_b'] as const;
const FEATURES = ['concurrency_keys', 'throttle_keys'];
const HOUR_MS = 3_600_000;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
  // Two orgs, so the check covers tenants that share nothing but the key's name.
  for (const ws of WORKSPACES) {
    const org = ws.replace('ws_', 'org_');
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [org]);
    await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [ws, org]);
    wfs.set(ws, await insertWorkflow(db.pool, { workspaceId: ws }));
  }
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM jobs');
  await db.pool.query('DELETE FROM throttle_buckets');
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

type Keys = { readonly concurrency: string } | { readonly throttle: string };

/** A due run in workspace `ws` carrying a key with a limit of 1. */
async function keyedRun(ws: string, keys: Keys, agoMs: number): Promise<string> {
  const id = `run_${randomUUID()}`;
  const concurrency = 'concurrency' in keys ? keys.concurrency : null;
  const throttle = 'throttle' in keys ? keys.throttle : null;
  await db.pool.query(
    `WITH r AS (
       INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         workspace_id, required_features)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', 'trace', $3, $5 FROM workflows w
        WHERE w.id = $2
       RETURNING id)
     INSERT INTO jobs (run_id, state, run_at, workspace_id, concurrency_key, concurrency_limit,
                       throttle_key, throttle_limit, throttle_period_ms)
     SELECT id, 'ready', now() - $4 * interval '1 millisecond', $3,
            $6::text, CASE WHEN $6::text IS NULL THEN NULL ELSE 1 END,
            $7::text, CASE WHEN $7::text IS NULL THEN NULL ELSE 1 END,
            CASE WHEN $7::text IS NULL THEN NULL ELSE $8::int END
       FROM r`,
    [id, wfs.get(ws), ws, agoMs, FEATURES, concurrency, throttle, HOUR_MS],
  );
  return id;
}

async function claimKeyed(): Promise<ClaimOutcome | ClaimContended | null> {
  return uow
    .transaction(async (r) => ({ ok: true, c: await r.jobs.claimKeyed('w1', 30_000, FEATURES) }))
    .then((x) => x.c);
}

/** Claims until nothing is offered; returns the runs leased, in order. */
async function drain(): Promise<string[]> {
  const leased: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const c = await claimKeyed();
    if (c === null) return leased;
    if (c.kind === 'claimed') leased.push(c.lease.runId);
  }
  throw new Error('the queue never emptied');
}

/** Waits until the current window of `periodMs` has at least `minLeftMs` to run. */
async function awayFromWindowEdge(periodMs: number, minLeftMs: number): Promise<void> {
  const { rows } = await db.pool.query<{ left_ms: string }>(
    `SELECT extract(epoch FROM date_bin($1 * interval '1 millisecond', now(),
              timestamptz '2000-01-01 00:00:00+00') + $1 * interval '1 millisecond' - now())
              * 1000 AS left_ms`,
    [periodMs],
  );
  const left = Number(rows[0]?.left_ms ?? '0');
  if (left < minLeftMs) await new Promise((r) => setTimeout(r, left + 20));
}

describe('keys are scoped by workspace', () => {
  it('REQ-744: a concurrency key at its limit in one workspace does not hold back the same key name in another', async () => {
    const a1 = await keyedRun('ws_keys_a', { concurrency: 'shared-name' }, 3_000);
    await keyedRun('ws_keys_a', { concurrency: 'shared-name' }, 2_000);
    const b1 = await keyedRun('ws_keys_b', { concurrency: 'shared-name' }, 1_000);
    // A's second run waits on A's first; B's run has its own slot under the same name.
    expect(await drain()).toEqual([a1, b1]);
    const { rows } = await db.pool.query<{ workspace_id: string; n: string }>(
      `SELECT workspace_id, count(*) AS n FROM jobs WHERE state = 'leased'
        GROUP BY workspace_id ORDER BY 1`,
    );
    expect(rows).toEqual([
      { workspace_id: 'ws_keys_a', n: '1' },
      { workspace_id: 'ws_keys_b', n: '1' },
    ]);
  });

  it("REQ-744: a throttle key's window in one workspace is not spent by the same key name in another", async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const a1 = await keyedRun('ws_keys_a', { throttle: 'shared-name' }, 3_000);
    await keyedRun('ws_keys_a', { throttle: 'shared-name' }, 2_000);
    const b1 = await keyedRun('ws_keys_b', { throttle: 'shared-name' }, 1_000);
    expect(await drain()).toEqual([a1, b1]);
    const { rows } = await db.pool.query<{ workspace_id: string; starts: number }>(
      `SELECT workspace_id, starts FROM throttle_buckets WHERE throttle_key = 'shared-name'
        ORDER BY 1`,
    );
    expect(rows).toEqual([
      { workspace_id: 'ws_keys_a', starts: 1 },
      { workspace_id: 'ws_keys_b', starts: 1 },
    ]);
  });
});
