import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, FailureStats, Run, TriggerResponse } from '@relay/contract';
import { createDb, createPool, createRunEventRepository, createUnitOfWork } from '@relay/db';
import type pg from 'pg';
import { createChangeFeedRelay } from '../../../src/services/change-feed-service.js';
import { FAILURE_CONSUMER } from '../../../src/services/failure-router.js';
import { changeFeedRepositories } from '../../../src/wiring.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-238 part one, D-510..D-513: a workflow names an `on_failure` workflow; the change feed's
// failure router starts it once per failed run, and GET /stats/failures groups failed runs by
// error code (the dead-letter view).

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let prod: ApiHarness;
let graded: ApiHarness;
let feedPool: pg.Pool;

function relay() {
  const feedRepos = changeFeedRepositories({ secrets: false });
  const router = prod.failureRouter;
  if (router === undefined) throw new Error('the production harness has no failure router');
  return createChangeFeedRelay<ReturnType<typeof feedRepos>>({
    uow: createUnitOfWork(createDb(feedPool), feedRepos),
    events: createRunEventRepository(createDb(feedPool)),
    consumers: [router],
    pollMs: 20,
    batchSize: 50,
    retention: { olderThanSeconds: 3_600, everyMs: 60_000, batch: 100 },
    log: { warn: () => undefined, error: () => undefined },
  });
}
let feed: ReturnType<typeof relay>;

beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_FAILURE_ROUTING: 'true' } }),
    startApi(),
  ]);
  feedPool = createPool(
    {
      connectionString: prod.tdb.url,
      max: 2,
      applicationName: 'relay-api:feed',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  feed = relay();
  // The first pass places the cursor at the feed's head, before any run below.
  await feed.tick();
});
afterAll(async () => {
  await feedPool.end();
  await Promise.all([prod.close(), graded.close()]);
});

function def(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `Failure ${id}`,
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
    ...extra,
  };
}

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const get = (h: ApiHarness, url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });

async function publish(body: Record<string, unknown>): Promise<void> {
  const id = String(body.id);
  const made = await post(prod, '/workflows', body);
  expect(made.statusCode, made.body).toBe(201);
  const res = await post(prod, `/workflows/${id}/publish`);
  expect(res.statusCode, res.body).toBe(200);
}

/** A draft saves as written; publish is where validation refuses it (D-024). */
async function refusedAtPublish(
  h: ApiHarness,
  body: Record<string, unknown>,
  code: string,
): Promise<void> {
  const made = await post(h, '/workflows', body);
  expect(made.statusCode, made.body).toBe(201);
  const res = await post(h, `/workflows/${String(body.id)}/publish`);
  expect(res.statusCode, res.body).toBe(422);
  expect(errorOf(res.body).code).toBe(code);
}

async function trigger(id: string): Promise<string> {
  const res = await post(prod, `/workflows/${id}/trigger`, { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/** Ends a run `failed` as the worker would, which writes its run.failed event. */
async function fail(runId: string, code: string): Promise<void> {
  const error = JSON.stringify({ code, message: `${code} at say`, node_id: 'say' });
  await sql`UPDATE runs SET status = 'failed', finished_at = now(), error = ${error}::jsonb
             WHERE id = ${runId}`.execute(prod.db);
}

/** Ticks until the failure router's cursor has passed `runId`'s last event. */
async function untilRouted(runId: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    await feed.tick();
    const res = await sql<{ passed: boolean }>`
      SELECT (c.xact_id, c.event_id) >= (e.xact_id, e.id) AS passed
        FROM run_event_cursors c, run_events e
       WHERE c.name = ${FAILURE_CONSUMER} AND e.run_id = ${runId}
       ORDER BY e.seq DESC LIMIT 1`.execute(prod.db);
    if (res.rows[0]?.passed === true) return;
    if (Date.now() > deadline) throw new Error(`the failure router did not pass ${runId}`);
    await sleep(25);
  }
}

async function handlerRuns(workflowId: string) {
  const res = await sql<{
    id: string;
    trigger_type: string;
    failure_of: string | null;
    input: Record<string, unknown>;
  }>`SELECT id, trigger_type, failure_of, input FROM runs
      WHERE workflow_id = ${workflowId} ORDER BY created_at, id`.execute(prod.db);
  return res.rows;
}

async function routeCount(outcome: string): Promise<number> {
  const text = await prod.metrics.registry.metrics();
  const line = text
    .split('\n')
    .find((l) => l.startsWith(`relay_failure_routes_total{outcome="${outcome}"}`));
  return line === undefined ? 0 : Number(line.split(' ').at(-1));
}

describe('failure routing (REQ-238)', () => {
  beforeAll(async () => {
    await publish(def('wf_fr_handler', { trigger: { type: 'on_failure' } }));
    await publish(def('wf_fr_main', { on_failure: { workflow_id: 'wf_fr_handler' } }));
  });

  it('REQ-238: a failed run starts its on_failure workflow once, with the failure as input', async () => {
    const failed = await trigger('wf_fr_main');
    await fail(failed, 'http_error');
    await untilRouted(failed);

    const runs = await handlerRuns('wf_fr_handler');
    expect(runs).toHaveLength(1);
    const handler = runs[0];
    expect(handler).toMatchObject({ trigger_type: 'on_failure', failure_of: failed });
    expect(handler?.input).toEqual({
      failed_run: {
        run_id: failed,
        workflow_id: 'wf_fr_main',
        error_code: 'http_error',
        node_id: 'say',
        failed_at: expect.stringMatching(/Z$/) as unknown,
      },
    });
    // The run response names the failed run; the snapshot drops on_failure (rolling deploys).
    const res = await get(prod, `/runs/${handler?.id ?? ''}`);
    expect(res.statusCode, res.body).toBe(200);
    const run = Run.parse(JSON.parse(res.body));
    expect(run).toMatchObject({ trigger_type: 'on_failure', failure_of: failed });
    const main = Run.parse(JSON.parse((await get(prod, `/runs/${failed}`)).body));
    expect(main.definition).not.toHaveProperty('on_failure');
    // Audited as the system starting it, beside the failed run's id.
    const audit = await sql<{
      action: string;
      actor_type: string;
      channel: string;
      summary: unknown;
    }>`
      SELECT action, actor_type, channel, summary FROM audit_events
       WHERE target_id = ${handler?.id ?? ''}`.execute(prod.db);
    expect(audit.rows).toEqual([
      {
        action: 'triggered',
        actor_type: 'system',
        channel: 'system',
        summary: { workflow_id: 'wf_fr_handler', trigger_type: 'on_failure', failure_of: failed },
      },
    ]);
    expect(await routeCount('routed')).toBeGreaterThanOrEqual(1);
  });

  it('REQ-238: replaying the feed over a routed failure starts nothing new', async () => {
    const before = await sql<{ xact_id: string; event_id: string }>`
      SELECT xact_id::text AS xact_id, event_id::text AS event_id
        FROM run_event_cursors WHERE name = ${FAILURE_CONSUMER}`.execute(prod.db);
    const cursor = before.rows[0];
    if (cursor === undefined) throw new Error('no failure router cursor');
    const failed = await trigger('wf_fr_main');
    await fail(failed, 'timeout');
    await untilRouted(failed);
    const duplicates = await routeCount('duplicate');
    // Back to before the failure, as after a crash between the insert and the cursor's move.
    await sql`UPDATE run_event_cursors SET xact_id = ${cursor.xact_id}::xid8,
               event_id = ${cursor.event_id}::bigint WHERE name = ${FAILURE_CONSUMER}`.execute(
      prod.db,
    );
    await untilRouted(failed);
    const runs = (await handlerRuns('wf_fr_handler')).filter((r) => r.failure_of === failed);
    expect(runs).toHaveLength(1);
    expect(await routeCount('duplicate')).toBe(duplicates + 1);
  });

  it('REQ-238: a failed handler run is a dead letter, never routed again', async () => {
    const failed = await trigger('wf_fr_main');
    await fail(failed, 'chain_check');
    await untilRouted(failed);
    const handler = (await handlerRuns('wf_fr_handler')).find((r) => r.failure_of === failed);
    if (handler === undefined) throw new Error('no handler run');
    const count = (await handlerRuns('wf_fr_handler')).length;
    await fail(handler.id, 'handler_broke');
    await untilRouted(handler.id);
    expect(await handlerRuns('wf_fr_handler')).toHaveLength(count);
  });

  it('REQ-238: a handler that is missing or not an on_failure workflow is refused and counted', async () => {
    await publish(def('wf_fr_plain'));
    await publish(def('wf_fr_wrong', { on_failure: { workflow_id: 'wf_fr_plain' } }));
    await publish(def('wf_fr_ghost', { on_failure: { workflow_id: 'wf_fr_nowhere' } }));
    const refused = await routeCount('refused');
    const a = await trigger('wf_fr_wrong');
    const b = await trigger('wf_fr_ghost');
    await fail(a, 'http_error');
    await fail(b, 'http_error');
    await untilRouted(b);
    expect(await handlerRuns('wf_fr_plain')).toHaveLength(0);
    expect(await routeCount('refused')).toBe(refused + 2);
  });

  it("REQ-238: the failed run's own version decides its handler, not a later publish", async () => {
    await publish(def('wf_fr_ver', { on_failure: { workflow_id: 'wf_fr_handler' } }));
    const failed = await trigger('wf_fr_ver');
    const res = await prod.app.inject({
      method: 'PUT',
      url: '/workflows/wf_fr_ver',
      headers: JSON_AUTH,
      payload: JSON.stringify(def('wf_fr_ver')),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await post(prod, '/workflows/wf_fr_ver/publish')).statusCode).toBe(200);
    await fail(failed, 'versioned');
    await untilRouted(failed);
    expect((await handlerRuns('wf_fr_handler')).some((r) => r.failure_of === failed)).toBe(true);
  });

  it('REQ-238: publish refuses a self handler and on_failure on a handler', async () => {
    await refusedAtPublish(
      prod,
      def('wf_fr_self', { on_failure: { workflow_id: 'wf_fr_self' } }),
      'invalid_on_failure',
    );
    await refusedAtPublish(
      prod,
      def('wf_fr_chain', {
        trigger: { type: 'on_failure' },
        on_failure: { workflow_id: 'wf_fr_handler' },
      }),
      'invalid_on_failure',
    );
  });

  it('REQ-238: GET /stats/failures groups failed runs by error code, with how many were routed', async () => {
    const res = await get(prod, '/stats/failures');
    expect(res.statusCode, res.body).toBe(200);
    const body = FailureStats.parse(JSON.parse(res.body));
    const byCode = new Map(body.groups.map((g) => [g.error_code, g]));
    expect(byCode.get('http_error')).toMatchObject({
      runs: 3,
      routed: 1,
      workflow_ids: ['wf_fr_ghost', 'wf_fr_main', 'wf_fr_wrong'],
    });
    expect(byCode.get('handler_broke')).toMatchObject({
      runs: 1,
      routed: 0,
      workflow_ids: ['wf_fr_handler'],
    });
    // Most runs first.
    expect(body.groups[0]?.error_code).toBe('http_error');
    const one = await get(prod, '/stats/failures?workflowId=wf_fr_main');
    const main = FailureStats.parse(JSON.parse(one.body));
    expect(main.groups.map((g) => [g.error_code, g.runs, g.routed])).toEqual([
      ['chain_check', 1, 1],
      ['http_error', 1, 1],
      ['timeout', 1, 1],
    ]);
    // The overview counts handler runs in total and by_status; by_trigger stays the v1 pair.
    const overview = await get(prod, '/stats');
    expect(overview.statusCode, overview.body).toBe(200);
    const wide = await get(
      prod,
      '/stats/failures?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z',
    );
    expect(wide.statusCode).toBe(400);
  });

  it('REQ-238: graded keeps v1: no on_failure, no on_failure trigger, no dead-letter route', async () => {
    await refusedAtPublish(
      graded,
      def('wf_fr_g1', { on_failure: { workflow_id: 'x' } }),
      'invalid_on_failure',
    );
    await refusedAtPublish(
      graded,
      def('wf_fr_g2', { trigger: { type: 'on_failure' } }),
      'invalid_trigger_type',
    );
    expect((await get(graded, '/stats/failures')).statusCode).toBe(404);
    expect(graded.failureRouter).toBeUndefined();
  });
});
