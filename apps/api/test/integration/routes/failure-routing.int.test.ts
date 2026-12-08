import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  compileUndoHandler,
  CreatedApiKey,
  ErrorBody,
  FailureStats,
  ProductionStats,
  RerunResponse,
  Run,
  TriggerResponse,
} from '@relay/contract';
import { createDb, createPool, createRunEventRepository, createUnitOfWork } from '@relay/db';
import type pg from 'pg';
import { z } from 'zod';
import { createLogger } from '../../../src/observability/logger.js';
import { createChangeFeedRelay } from '../../../src/services/change-feed-service.js';
import { FAILURE_CONSUMER } from '../../../src/services/failure-router.js';
import { changeFeedRepositories } from '../../../src/wiring.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-238 part one, D-510..D-512: a workflow names an `on_failure` workflow; the change feed's
// failure router starts it once per failed run, and GET /stats/failures groups failed runs by
// error code (the dead-letter view).

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const ROUTING_ENV = {
  RELAY_PROFILE: 'production',
  RELAY_FAILURE_ROUTING: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
};

let prod: ApiHarness;
let graded: ApiHarness;
let defaults: ApiHarness;
let feedPool: pg.Pool;
const logLines: string[] = [];
let publishRaceFor: string | undefined;

function relay(api = prod) {
  const repositories = changeFeedRepositories({ secrets: true });
  const feedRepos: typeof repositories = (ex) => {
    const repos = repositories(ex);
    return {
      ...repos,
      async failureRoutes(workspaceId) {
        const scoped = await repos.failureRoutes(workspaceId);
        return {
          ...scoped,
          runs: {
            ...scoped.runs,
            createQueued: (run) =>
              publishRaceFor !== undefined && run.failureOf === publishRaceFor
                ? Promise.resolve({ kind: 'changed' })
                : scoped.runs.createQueued(run),
          },
        };
      },
    };
  };
  const router = api.failureRouter;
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
  [prod, graded, defaults] = await Promise.all([
    startApi({
      env: ROUTING_ENV,
      logger: createLogger({ level: 'warn' }, { write: (line: string) => logLines.push(line) }),
    }),
    startApi(),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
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
  await feed.initializeCursor(FAILURE_CONSUMER);
});
afterAll(async () => {
  await feedPool.end();
  await Promise.all([prod.close(), graded.close(), defaults.close()]);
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

/**
 * Waits until every event of `runIds` is below the feed's horizon. The feed reads only past the
 * oldest open transaction on the server, so a busy suite can hold one run's failure back a pass.
 */
async function untilVisible(runIds: readonly string[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = await sql<{ visible: boolean }>`
      SELECT coalesce(bool_and(e.xact_id < pg_snapshot_xmin(pg_current_snapshot())), false) AS visible
        FROM run_events e
       WHERE e.run_id = ANY(${runIds}::text[])`.execute(prod.db);
    if (res.rows[0]?.visible === true) return;
    if (Date.now() > deadline) throw new Error(`the feed never saw ${runIds.join(', ')}`);
    await sleep(25);
  }
}

/** Ticks until the failure router's cursor has passed `runId`'s last event. */
async function untilRouted(runId: string, consumer = feed): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    await consumer.tick();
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
  const metric = prod.metrics.registry.getSingleMetric('relay_failure_routes_total');
  if (metric === undefined) return 0;
  return (await metric.get()).values.find((v) => v.labels['outcome'] === outcome)?.value ?? 0;
}

describe('failure routing (REQ-238)', () => {
  beforeAll(async () => {
    await publish(def('wf_fr_handler', { trigger: { type: 'on_failure' } }));
    await publish(def('wf_fr_main', { on_failure: { workflow_id: 'wf_fr_handler' } }));
  });

  it('REQ-238: a failure before the first poll starts its handler once, with the failure as input', async () => {
    const failed = await trigger('wf_fr_main');
    await fail(failed, 'http_error');
    await untilVisible([failed]);
    // A second replica starting after this failure must leave the existing cursor in place.
    await feed.initializeCursor(FAILURE_CONSUMER);
    await untilRouted(failed);

    const runs = await handlerRuns('wf_fr_handler');
    expect(runs).toHaveLength(1);
    const handler = runs[0];
    const main = Run.parse(JSON.parse((await get(prod, `/runs/${failed}`)).body));
    expect(handler).toMatchObject({ trigger_type: 'on_failure', failure_of: failed });
    expect(handler?.input).toEqual({
      failed_run: {
        id: failed,
        workflow_id: 'wf_fr_main',
        error_code: 'http_error',
        node_id: 'say',
        failed_at: main.finished_at,
        // REQ-583: nothing in this run succeeded, so the undo context is empty.
        input: {},
        succeeded_nodes: [],
        steps: {},
      },
    });
    // The run response names the failed run and the source snapshot retains its handler.
    const res = await get(prod, `/runs/${handler?.id ?? ''}`);
    expect(res.statusCode, res.body).toBe(200);
    const run = Run.parse(JSON.parse(res.body));
    expect(run).toMatchObject({ trigger_type: 'on_failure', failure_of: failed });
    expect(main.definition.on_failure).toEqual({ workflow_id: 'wf_fr_handler' });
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

  it('REQ-238: malformed routing data is refused and unrelated snapshot fields do not stall routing', async () => {
    const source = 'wf_fr_malformed';
    await publish(def(source, { on_failure: { workflow_id: 'wf_fr_handler' } }));
    const refused = await routeCount('refused');
    const malformed = await trigger(source);
    const routable = await trigger(source);
    await sql`UPDATE runs SET definition_snapshot = definition_snapshot || '{"on_failure":null}'::jsonb
              WHERE id = ${malformed}`.execute(prod.db);
    await sql`UPDATE runs SET definition_snapshot = definition_snapshot - 'nodes'
              WHERE id = ${routable}`.execute(prod.db);
    await fail(malformed, 'bad_route');
    await fail(routable, 'valid_route');
    await untilVisible([malformed, routable]);
    await untilRouted(routable);

    const runs = await handlerRuns('wf_fr_handler');
    expect(runs.find((r) => r.failure_of === malformed)).toBeUndefined();
    expect(runs.find((r) => r.failure_of === routable)).toBeDefined();
    expect(await routeCount('refused')).toBe(refused + 1);
    expect(
      logLines.filter(
        (line) => line.includes(malformed) && line.includes('failure handler refused'),
      ),
    ).toHaveLength(1);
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
    const handlerEvents = () =>
      sql<{ id: string; run_id: string }>`
      SELECT id, run_id FROM run_events WHERE workflow_id = 'wf_fr_handler' ORDER BY id
    `.execute(prod.db);
    const events = await handlerEvents();
    // Replay the committed batch by rewinding the cursor.
    await sql`UPDATE run_event_cursors SET xact_id = ${cursor.xact_id}::xid8,
               event_id = ${cursor.event_id}::bigint WHERE name = ${FAILURE_CONSUMER}`.execute(
      prod.db,
    );
    await untilRouted(failed);
    const runs = (await handlerRuns('wf_fr_handler')).filter((r) => r.failure_of === failed);
    expect(runs).toHaveLength(1);
    expect((await handlerEvents()).rows).toEqual(events.rows);
    expect(await routeCount('duplicate')).toBe(duplicates + 1);
  });

  it('REQ-238: a failed handler run is a dead letter, never routed again', async () => {
    const failed = await trigger('wf_fr_main');
    await fail(failed, 'chain_check');
    await untilRouted(failed);
    const handler = (await handlerRuns('wf_fr_handler')).find((r) => r.failure_of === failed);
    if (handler === undefined) throw new Error('no handler run');
    await publish(def('wf_fr_chain_target', { trigger: { type: 'on_failure' } }));
    // Exercise the router's guard even if a snapshot contains an invalid chain.
    await sql`UPDATE runs SET definition_snapshot = definition_snapshot ||
      '{"on_failure":{"workflow_id":"wf_fr_chain_target"}}'::jsonb WHERE id = ${handler.id}`.execute(
      prod.db,
    );
    const routed = await routeCount('routed');
    await fail(handler.id, 'handler_broke');
    await untilRouted(handler.id);
    expect(await handlerRuns('wf_fr_chain_target')).toHaveLength(0);
    expect(await routeCount('routed')).toBe(routed);
  });

  it.each([
    ['wf_fr_ghost', 'wf_fr_nowhere', 'workflow_not_published', 'does not exist', 'http_error'],
    [
      'wf_fr_wrong',
      'wf_fr_plain',
      'workflow_not_published',
      'has no serving on_failure trigger',
      'http_error',
    ],
    [
      'wf_fr_draft_source',
      'wf_fr_draft',
      'workflow_not_published',
      'is not published',
      'unpublished',
    ],
    [
      'wf_fr_secret_source',
      'wf_fr_secret',
      'secret_missing',
      'has no active version',
      'missing_secret',
    ],
  ])(
    'REQ-238: %s logs and counts a permanent handler refusal',
    async (source, target, code, reason, failure) => {
      if (target === 'wf_fr_plain') await publish(def(target));
      if (target === 'wf_fr_draft') {
        const made = await post(
          prod,
          '/workflows',
          def(target, { trigger: { type: 'on_failure' } }),
        );
        expect(made.statusCode, made.body).toBe(201);
      }
      if (target === 'wf_fr_secret') {
        await publish(
          def(target, {
            trigger: { type: 'on_failure' },
            nodes: [
              {
                id: 'say',
                type: 'http_request',
                next: null,
                params: {
                  method: 'POST',
                  url: 'https://example.test',
                  headers: { Authorization: { $secret: 'MISSING_TOKEN' } },
                },
              },
            ],
          }),
        );
      }
      await publish(def(source, { on_failure: { workflow_id: target } }));
      const refused = await routeCount('refused');
      const failed = await trigger(source);
      await fail(failed, failure);
      await untilRouted(failed);
      await feed.tick();
      expect(await handlerRuns(target)).toHaveLength(0);
      expect(await routeCount('refused')).toBe(refused + 1);
      const logs = logLines.filter(
        (line) => line.includes(failed) && line.includes('failure handler refused'),
      );
      expect(logs).toHaveLength(1);
      const log = z
        .object({
          handler_id: z.string(),
          run_id: z.string(),
          code: z.string(),
          message: z.string(),
        })
        .parse(JSON.parse(logs[0] ?? ''));
      expect(log).toMatchObject({
        handler_id: target,
        run_id: failed,
        code,
      });
      expect(log.message).toContain(reason);
    },
  );

  it('REQ-238: manual and webhook requests cannot start a handler', async () => {
    const before = await handlerRuns('wf_fr_handler');
    const manual = await post(prod, '/workflows/wf_fr_handler/trigger', { input: {} });
    expect(manual.statusCode, manual.body).toBe(400);
    expect(errorOf(manual.body).code).toBe('invalid_request');
    const webhook = await post(prod, '/hooks/wf_fr_handler', {});
    expect(webhook.statusCode, webhook.body).toBe(404);
    expect(await handlerRuns('wf_fr_handler')).toEqual(before);
  });

  it('REQ-238: a finished handler can be re-run without claiming the failure again', async () => {
    const failed = await trigger('wf_fr_main');
    await fail(failed, 'rerun_source');
    await untilRouted(failed);
    const handler = (await handlerRuns('wf_fr_handler')).find((r) => r.failure_of === failed);
    if (handler === undefined) throw new Error('no handler run');
    await sql`UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id = ${handler.id}`.execute(
      prod.db,
    );
    const res = await post(prod, `/runs/${handler.id}/rerun`, { confirm: true });
    expect(res.statusCode, res.body).toBe(202);
    const rerun = RerunResponse.parse(JSON.parse(res.body));
    expect(rerun.rerun_of).toBe(handler.id);
    expect((await handlerRuns('wf_fr_handler')).find((r) => r.id === rerun.run_id)).toEqual({
      id: rerun.run_id,
      trigger_type: 'on_failure',
      failure_of: null,
      input: handler.input,
    });
    const detail = await get(prod, `/runs/${rerun.run_id}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(Run.parse(detail.json())).toMatchObject({
      trigger_type: 'on_failure',
      rerun_of: handler.id,
    });
  });

  it('REQ-238: workflow_changed rolls back the batch and the next pass retries it', async () => {
    const first = await trigger('wf_fr_main');
    const second = await trigger('wf_fr_main');
    const routed = await routeCount('routed');
    await fail(first, 'publish_race');
    await fail(second, 'publish_race');
    publishRaceFor = second;
    try {
      await untilVisible([first, second]);
      await expect(feed.tick()).rejects.toThrow(/changed while routing/);
      expect(
        (await handlerRuns('wf_fr_handler')).filter(
          (r) => r.failure_of === first || r.failure_of === second,
        ),
      ).toEqual([]);
      expect(await routeCount('routed')).toBe(routed);
    } finally {
      publishRaceFor = undefined;
    }
    await untilRouted(second);
    expect(
      (await handlerRuns('wf_fr_handler')).filter(
        (r) => r.failure_of === first || r.failure_of === second,
      ),
    ).toHaveLength(2);
    expect(await routeCount('routed')).toBe(routed + 2);
  });

  it('REQ-238: failure stats require runs:read', async () => {
    for (const [scope, status] of [
      ['runs:read', 200],
      ['workflows:read', 403],
    ] as const) {
      const made = await post(prod, '/api-keys', { name: scope, scopes: [scope] });
      expect(made.statusCode, made.body).toBe(201);
      const { key } = CreatedApiKey.parse(JSON.parse(made.body));
      const res = await prod.app.inject({
        method: 'GET',
        url: '/stats/failures',
        headers: { authorization: `Bearer ${key}` },
      });
      expect(res.statusCode, res.body).toBe(status);
    }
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
    const failures = await sql<{ id: string; finished_at: Date }>`
      SELECT id, finished_at FROM runs WHERE error->>'code' = 'http_error'
      ORDER BY finished_at DESC, id DESC`.execute(prod.db);
    const res = await get(prod, '/stats/failures');
    expect(res.statusCode, res.body).toBe(200);
    const body = FailureStats.parse(JSON.parse(res.body));
    const byCode = new Map(body.groups.map((g) => [g.error_code, g]));
    expect(byCode.get('http_error')).toMatchObject({
      runs: 3,
      routed: 1,
      workflow_ids: ['wf_fr_ghost', 'wf_fr_main', 'wf_fr_wrong'],
      last_failed_at: failures.rows[0]?.finished_at.toISOString(),
      recent_run_ids: failures.rows.map((row) => row.id),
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
      ['publish_race', 2, 2],
      ['chain_check', 1, 1],
      ['http_error', 1, 1],
      ['rerun_source', 1, 1],
      ['timeout', 1, 1],
    ]);
    const overview = await get(prod, '/stats');
    expect(overview.statusCode, overview.body).toBe(200);
    const stats = ProductionStats.parse(JSON.parse(overview.body));
    const count = await sql<{ n: string }>`
      SELECT count(*) AS n FROM runs WHERE trigger_type = 'on_failure'
        AND created_at >= ${stats.from}::timestamptz AND created_at < ${stats.to}::timestamptz`.execute(
      prod.db,
    );
    expect(stats.runs.by_trigger.on_failure).toBeGreaterThan(0);
    expect(stats.runs.by_trigger.on_failure).toBe(Number(count.rows[0]?.n));
    const wide = await get(
      prod,
      '/stats/failures?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z',
    );
    expect(wide.statusCode).toBe(400);
  });

  it('REQ-238: failure stats count a failure by its finish time, from inclusive and to exclusive', async () => {
    const workflow = 'wf_fr_stats_bounds';
    await publish(def(workflow));
    const from = '2026-01-01T00:00:00Z';
    const to = '2026-01-02T00:00:00Z';
    const atFrom = await trigger(workflow);
    const inside = await trigger(workflow);
    const atTo = await trigger(workflow);
    const before = await trigger(workflow);
    const error = JSON.stringify({ code: 'stats_bounds', message: 'failure' });
    for (const [id, createdAt, finishedAt] of [
      [atFrom, '2025-12-31T23:00:00Z', from],
      [inside, '2026-01-01T11:00:00Z', '2026-01-01T12:00:00Z'],
      [atTo, from, to],
      [before, '2025-12-31T10:00:00Z', '2025-12-31T23:59:59Z'],
    ] as const) {
      await sql`UPDATE runs
                 SET status = 'failed', error = ${error}::jsonb,
                     created_at = ${createdAt}::timestamptz, finished_at = ${finishedAt}::timestamptz
                 WHERE id = ${id}`.execute(prod.db);
    }
    const res = await get(prod, `/stats/failures?workflowId=${workflow}&from=${from}&to=${to}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(FailureStats.parse(res.json()).groups).toEqual([
      {
        error_code: 'stats_bounds',
        runs: 2,
        routed: 0,
        last_failed_at: '2026-01-01T12:00:00.000Z',
        workflow_ids: [workflow],
        recent_run_ids: [inside, atFrom],
      },
    ]);
  });

  it('REQ-238: graded and default production refuse the field and trigger and omit failure stats', async () => {
    for (const h of [graded, defaults]) {
      await refusedAtPublish(
        h,
        def('wf_fr_g1', { on_failure: { workflow_id: 'x' } }),
        'invalid_on_failure',
      );
      await refusedAtPublish(
        h,
        def('wf_fr_g2', { trigger: { type: 'on_failure' } }),
        'unknown_trigger_config',
      );
      expect((await get(h, '/stats/failures')).statusCode).toBe(404);
      expect(h.failureRouter).toBeUndefined();
    }
  });

  it('REQ-238: routing uses the serving handler version and bypasses a full queue', async () => {
    const handler = 'wf_fr_serving_handler';
    const handlerDef = def(handler, { trigger: { type: 'on_failure' } });
    await publish(handlerDef);
    const source = 'wf_fr_serving_source';
    await publish(def(source, { on_failure: { workflow_id: handler } }));
    const failed = await trigger(source);
    await fail(failed, 'queue_check');
    const updated = await prod.app.inject({
      method: 'PUT',
      url: `/workflows/${handler}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ ...handlerDef, name: 'Updated handler' }),
    });
    expect(updated.statusCode, updated.body).toBe(200);
    const published = await post(prod, `/workflows/${handler}/publish`);
    expect(published.statusCode, published.body).toBe(200);

    const capped = await startApi({
      database: prod.tdb,
      env: { ...ROUTING_ENV, RELAY_QUEUE_ADMISSION: 'true', RELAY_MAX_READY_JOBS: '1' },
    });
    try {
      const full = await post(capped, `/workflows/${source}/trigger`, { input: {} });
      expect(full.statusCode, full.body).toBe(503);
      expect(errorOf(full.body).code).toBe('queue_full');
      await untilRouted(failed, relay(capped));
      const runs = await prod.db
        .selectFrom('runs')
        .select('workflow_version')
        .where('failure_of', '=', failed)
        .execute();
      expect(runs).toEqual([{ workflow_version: 2 }]);
    } finally {
      await capped.close();
    }
  });
});

describe('undo actions (REQ-583)', () => {
  /** Writes a step row as the worker would have. */
  async function step(
    runId: string,
    stepSeq: number,
    nodeId: string,
    status: string,
    output: unknown,
    carriedFrom: string | null = null,
  ): Promise<void> {
    await sql`INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, finished_at,
                                 carried_from_run_id, carried_from_step_seq)
      VALUES (${runId}, ${stepSeq}, ${nodeId}, 'notify', ${status}, ${JSON.stringify(output)}::jsonb, now(),
              ${carriedFrom}, ${carriedFrom === null ? null : stepSeq})`.execute(prod.db);
  }

  it('REQ-583: the handler gets the failed run input, the nodes that succeeded and their latest outputs', async () => {
    await publish(def('wf_undo_handler', { trigger: { type: 'on_failure' } }));
    await publish(def('wf_undo_main', { on_failure: { workflow_id: 'wf_undo_handler' } }));
    const res = await post(prod, '/workflows/wf_undo_main/trigger', { input: { amount: 250 } });
    expect(res.statusCode, res.body).toBe(202);
    const failed = TriggerResponse.parse(JSON.parse(res.body)).run_id;
    // A carried step was undone by its source run's own handler, so it isn't listed again.
    const source = await trigger('wf_fr_main');
    await step(failed, 1, 'booked', 'succeeded', { body: { id: 'bk_1' } }, source);
    // A loop sent twice, then a send failed; only the latest success of each node counts.
    await step(failed, 2, 'charge', 'succeeded', { body: { id: 'ch_old' } });
    await step(failed, 3, 'charge', 'succeeded', { body: { id: 'ch_new' } });
    await step(failed, 4, 'big', 'succeeded', { text: 'x'.repeat(40 * 1024) });
    await step(failed, 5, 'ship', 'failed', null);
    await step(failed, 6, 'mail', 'waiting', null);
    await fail(failed, 'undo_source');
    await untilRouted(failed);
    const handler = (await handlerRuns('wf_undo_handler')).find((r) => r.failure_of === failed);
    expect(handler?.input['failed_run']).toMatchObject({
      id: failed,
      input: { amount: 250 },
      succeeded_nodes: ['big', 'charge'],
      steps: {
        // Over 32 KiB: never read back, only marked.
        big: { step_seq: 4, output_omitted: true },
        charge: { step_seq: 3, output: { body: { id: 'ch_new' } } },
      },
    });
  });

  it('REQ-583: a compiled undo handler publishes, and an undo that fails lands in the dead-letter view', async () => {
    const source = def('wf_undo_src2');
    const compiled = compileUndoHandler(
      {
        id: 'wf_undo_src2',
        entry: 'say',
        nodes: [
          {
            id: 'say',
            type: 'notify',
            params: { channel: 'chat', to: '#x', message: 'hi' },
            next: null,
          },
        ],
      },
      {
        say: {
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'take back {{nodes.say.output.id}}' },
        },
      },
      { id: 'wf_undo_src2_undo', requiresApproval: (t) => t === 'order_action' },
    );
    if (!compiled.ok) throw new Error(compiled.reason);
    await publish({ ...compiled.definition });
    await publish({ ...source, on_failure: { workflow_id: 'wf_undo_src2_undo' } });
    const failed = await trigger('wf_undo_src2');
    await fail(failed, 'undo_source');
    await untilRouted(failed);
    const handler = (await handlerRuns('wf_undo_src2_undo')).find((r) => r.failure_of === failed);
    if (handler === undefined) throw new Error('no handler run');
    // The undo's own failure, as the worker would end it.
    await fail(handler.id, 'undo_failed');
    await untilRouted(handler.id);
    const stats = FailureStats.parse(
      JSON.parse((await get(prod, '/stats/failures?workflowId=wf_undo_src2_undo')).body),
    );
    expect(stats.groups.map((g) => [g.error_code, g.runs, g.routed, g.recent_run_ids])).toEqual([
      ['undo_failed', 1, 0, [handler.id]],
    ]);
  });
});
