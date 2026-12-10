import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createEvalWorkRepository, createPool, type EvalWorkRepository } from '@relay/db';
import {
  loadCatalog,
  ROUTE_VERSION_HEADER,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '@relay/engine';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { createEvalRunner, type EvalRunnerDeps } from '../../src/services/eval-runner.js';
import type { OpenedRunKey, RunKeyResolver } from '../../src/services/run-key-resolver.js';

// REQ-500 part three (D-1678): an eval run may call one of its workspace's gateway routes
// instead of a model. Each case goes to the route with the workspace's run key; the first
// version the gateway answers from is pinned on the run, fenced on the lease, before that case's
// result is stored, so every later case and any reclaim calls the same version. Runs as the
// relay_worker role, so the route_version grant is proven too.

const WS = 'ws_default';
const suffix = randomBytes(4).toString('hex');
const WORKER_LOGIN = `relay_worker_er_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');
const RUN_KEY = 'rk_test_placeholder';
const log = pino({ level: 'silent' });
const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
  required: ['category'],
};
const CASES = Array.from({ length: 3 }, (_, i) => ({
  id: `c${String(i)}`,
  input: { subject: `ticket ${String(i)}` },
  expected: { category: i % 2 === 0 ? 'billing' : 'bug' },
}));

let db: TestDatabase;
let workerPool: pg.Pool;
let repo: EvalWorkRepository;

function urlAs(login: string): string {
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  return u.toString();
}

/** A gateway stand-in: answers each case right and names the version it served. */
function gateway(served: (req: AiRequest) => number): {
  provider: AiProvider;
  seen: AiRequest[];
} {
  const seen: AiRequest[] = [];
  return {
    seen,
    provider: {
      complete: (req) => {
        seen.push(req);
        const n = Number(/ticket (\d+)/.exec(req.messages.at(-1)?.content ?? '')?.[1] ?? '0');
        const answer: AiResponse = {
          text: JSON.stringify({ category: n % 2 === 0 ? 'billing' : 'bug' }),
          model: 'alpha-small',
          usage: { prompt: 40, completion: 5 },
          finishReason: 'stop',
          meta: { [ROUTE_VERSION_HEADER]: String(served(req)), 'x-prism-cost-usd': '0.000010' },
        };
        return Promise.resolve(answer);
      },
    },
  };
}

const keys = (opened: OpenedRunKey): RunKeyResolver & { opened: string[] } => {
  const seen: string[] = [];
  return {
    opened: seen,
    open: (workspaceId) => {
      seen.push(workspaceId);
      return Promise.resolve(opened);
    },
  };
};
const goodKeys = (): ReturnType<typeof keys> => keys({ ok: true, apiKey: RUN_KEY });

function deps(
  owner: string,
  provider: AiProvider,
  runKeys: RunKeyResolver | undefined,
  shutdown?: AbortSignal,
): EvalRunnerDeps {
  return {
    repo,
    provider,
    // A tight allowlist: a routed run must never be refused by it (the route picks the model).
    ai: { model: 'alpha-small', maxTokens: 256, timeoutMs: 5_000, allowed: new Set() },
    spec: catalog.node('ai'),
    owner,
    leaseSeconds: 30,
    heartbeatMs: 10_000,
    shutdown: shutdown ?? new AbortController().signal,
    log,
    ...(runKeys === undefined ? {} : { runKeys }),
  };
}

async function queueRun(route: string | null, version: number | null = null): Promise<string> {
  const id = `evr_${randomUUID()}`;
  await db.pool.query(
    `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, model, cases_total,
                            route, route_version)
     VALUES ($1, $2, 'triage', 1, NULL, $3, $4, $5)`,
    [id, WS, CASES.length, route, version],
  );
  return id;
}

async function runRow(id: string): Promise<Record<string, unknown>> {
  const res = await db.pool.query<Record<string, unknown>>(
    `SELECT state, lease_owner, error_code, route, route_version, model,
            lease_expires_at <= now() AS lapsed
       FROM eval_runs WHERE id = $1`,
    [id],
  );
  return res.rows[0] ?? {};
}

async function outcomes(id: string): Promise<string[]> {
  const res = await db.pool.query<{ outcome: string }>(
    'SELECT outcome FROM eval_results WHERE run_id = $1 ORDER BY case_index',
    [id],
  );
  return res.rows.map((r) => r.outcome);
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `CREATE ROLE ${WORKER_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`,
  );
  workerPool = createPool(
    {
      connectionString: urlAs(WORKER_LOGIN),
      max: 4,
      applicationName: 'relay-worker:eval-routes',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  repo = createEvalWorkRepository(createDb(workerPool), '*');
  await db.pool.query(
    `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, model, cases)
     VALUES ($1, 'triage', 1, 'Classify: {{trigger.body.subject}}', $2, NULL, $3)`,
    [WS, JSON.stringify(SCHEMA), JSON.stringify(CASES)],
  );
});
afterAll(async () => {
  await workerPool.end();
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM eval_runs');
});

describe('eval runs on a route', () => {
  it('REQ-500: a routed run calls the route with the run key and pins the first answered version', async () => {
    const id = await queueRun('triage-route');
    // The gateway serves its newest (7) to an unpinned call and whatever a pinned call asks for.
    const gw = gateway((req) => req.route?.version ?? 7);
    const runKeys = goodKeys();
    expect(await createEvalRunner(deps('worker-a', gw.provider, runKeys)).pass()).toBe(1);

    expect(await runRow(id)).toMatchObject({
      state: 'succeeded',
      route: 'triage-route',
      route_version: 7,
      model: null,
    });
    expect(await outcomes(id)).toEqual(['pass', 'pass', 'pass']);
    // The key is opened once per run, for the run's own workspace.
    expect(runKeys.opened).toEqual([WS]);
    expect(gw.seen.map((r) => r.model)).toEqual(['triage-route', 'triage-route', 'triage-route']);
    expect(gw.seen.map((r) => r.route?.apiKey)).toEqual([RUN_KEY, RUN_KEY, RUN_KEY]);
    // The first case sends no version; every later one sends the pinned one.
    expect(gw.seen.map((r) => r.route?.version)).toEqual([undefined, 7, 7]);
  });

  it('REQ-500: a run started at a route version sends it on every case and keeps it', async () => {
    const id = await queueRun('triage-route', 3);
    const gw = gateway((req) => req.route?.version ?? 9);
    await createEvalRunner(deps('worker-a', gw.provider, goodKeys())).pass();
    expect(gw.seen.map((r) => r.route?.version)).toEqual([3, 3, 3]);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded', route_version: 3 });
  });

  it('REQ-500: a reclaimed run keeps calling the version its first holder pinned', async () => {
    const id = await queueRun('triage-route');
    // Worker A gets case 0 answered from version 7, then shuts down mid case 1.
    const shutdown = new AbortController();
    let n = 0;
    const first = gateway(() => 7);
    const stopping: AiProvider = {
      complete: (req, signal) => {
        n += 1;
        if (n === 1) return first.provider.complete(req, signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
          shutdown.abort();
        });
      },
    };
    await createEvalRunner(deps('worker-a', stopping, goodKeys(), shutdown.signal)).pass();
    expect(await runRow(id)).toMatchObject({ state: 'running', route_version: 7 });
    expect(await outcomes(id)).toEqual(['pass']);

    // The gateway's newest is 8 by now; B must still call 7.
    const later = gateway((req) => req.route?.version ?? 8);
    expect(await createEvalRunner(deps('worker-b', later.provider, goodKeys())).pass()).toBe(1);
    expect(later.seen.map((r) => r.route?.version)).toEqual([7, 7]);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded', route_version: 7 });
    expect(await outcomes(id)).toEqual(['pass', 'pass', 'pass']);
  });

  it('REQ-500: a workspace with no run key fails the run with ai_run_key_missing before any call', async () => {
    const id = await queueRun('triage-route');
    const gw = gateway(() => 7);
    const runKeys = keys({
      ok: false,
      result: {
        kind: 'failed',
        class: 'permanent',
        error: { code: 'ai_run_key_missing', message: 'the workspace has no run key' },
      },
    });
    expect(await createEvalRunner(deps('worker-a', gw.provider, runKeys)).pass()).toBe(1);
    expect(await runRow(id)).toMatchObject({
      state: 'failed',
      error_code: 'ai_run_key_missing',
      lease_owner: null,
    });
    expect(gw.seen).toEqual([]);
    expect(await outcomes(id)).toEqual([]);
  });

  it('REQ-500: an unreachable key service puts the run back for a while, and newer runs go first', async () => {
    const id = await queueRun('triage-route');
    const newer = await queueRun(null);
    const gw = gateway(() => 7);
    const runKeys = keys({
      ok: false,
      result: {
        kind: 'failed',
        class: 'transient',
        error: { code: 'secret_unavailable', message: 'key service down' },
      },
    });
    // 0, so the loop waits for its next poll instead of reclaiming at once.
    expect(await createEvalRunner(deps('worker-a', gw.provider, runKeys)).pass()).toBe(0);
    expect(await runRow(id)).toMatchObject({ state: 'running', lapsed: false, error_code: null });
    expect(gw.seen).toEqual([]);
    // Deferred, not released: the next pass takes the newer run instead of retaking this one.
    const b = createEvalRunner(deps('worker-b', gw.provider, goodKeys()));
    expect(await b.pass()).toBe(1);
    expect(await runRow(newer)).toMatchObject({ state: 'succeeded' });
    expect(await b.pass()).toBe(0);
    // Once the wait is over and the key opens, it is worked.
    await db.pool.query(`UPDATE eval_runs SET lease_expires_at = now() WHERE id = $1`, [id]);
    expect(await b.pass()).toBe(1);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded', route_version: 7 });
  });

  it('REQ-500: a worker that cannot open run keys leaves routed runs and takes the rest', async () => {
    const routed = await queueRun('triage-route');
    const plain = await queueRun(null);
    const gw = gateway(() => 7);
    const runner = createEvalRunner(deps('worker-a', gw.provider, undefined));
    // Its tight allowlist still allows AI_MODEL, so the unrouted run is worked to the end.
    expect(await runner.pass()).toBe(1);
    expect(await runner.pass()).toBe(0);
    expect(await runRow(routed)).toMatchObject({ state: 'queued', lease_owner: null });
    expect(await runRow(plain)).toMatchObject({ state: 'succeeded' });
    expect(gw.seen.every((r) => r.route === undefined)).toBe(true);
  });

  it('REQ-500: a pin from a worker that lost the lease, or over an earlier pin, changes nothing', async () => {
    const id = await queueRun('triage-route');
    const claimed = await repo.claim('worker-a', 30, { routes: true });
    expect(claimed).toMatchObject({ id, route: 'triage-route', routeVersion: null });
    expect(await repo.pinRoute(id, 'worker-b', 5)).toBe(false);
    expect(await repo.pinRoute(id, 'worker-a', 5)).toBe(true);
    // Pinned once: a second answer from another version never moves it.
    expect(await repo.pinRoute(id, 'worker-a', 6)).toBe(false);
    expect(await runRow(id)).toMatchObject({ route_version: 5 });
    // An unrouted run has nothing to pin.
    const plain = await queueRun(null);
    await db.pool.query(
      `UPDATE eval_runs SET lease_owner = $2, state = 'running',
              lease_expires_at = now() + interval '30 seconds' WHERE id = $1`,
      [plain, 'worker-a'],
    );
    expect(await repo.pinRoute(plain, 'worker-a', 5)).toBe(false);
    expect(await runRow(plain)).toMatchObject({ route_version: null });
  });

  it('REQ-500: the table refuses a version with no route, a route with a model, and a bad alias', async () => {
    const insert = (route: string | null, version: number | null, model: string | null) =>
      db.pool.query(
        `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, model, cases_total,
                                route, route_version)
         VALUES ($1, $2, 'triage', 1, $3, 3, $4, $5)`,
        [`evr_${randomUUID()}`, WS, model, route, version],
      );
    await expect(insert(null, 2, null)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('triage-route', null, 'alpha-small')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert('Triage/Route', null, null)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('triage-route', 10_000, null)).rejects.toMatchObject({ code: '23514' });
  });
});
