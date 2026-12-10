import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { z } from 'zod';
import {
  TriggerResponse,
  WebhookDeliveryList,
  WebhookWithSecret,
  WEBHOOK_EVENT_TYPES,
} from '@relay/contract';
import {
  createDb,
  createPool,
  createRepositories,
  createRunEventRepository,
  createUnitOfWork,
  createWebhookDeriveRepository,
} from '@relay/db';
import { seedTwoTenants, type TenantSeed } from '../../../../test/harness/two-tenant.js';
import { createLogger } from '../../src/observability/logger.js';
import { createChangeFeedRelay } from '../../src/services/change-feed-service.js';
import { createWebhookDeriver, WEBHOOK_CONSUMER } from '../../src/services/webhook-deriver.js';
import { setTenancyMode } from '../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../support/api-harness.js';
import { FULL_PRODUCTION } from '../support/full-production.js';
import { openStream, runsOf } from '../support/sse.js';
import { sessionFor } from '../leak/session.js';

// The side-channel suite (REQ-762), part one: the channels that carry run events. Tenant A
// listens on the SSE feed and on a change-feed webhook while tenant B runs, in multi mode on one
// api; A must see its own runs there and none of B's. A's request log lines are checked too.

const JSON_TYPE = { 'content-type': 'application/json' };

let h: ApiHarness;
let base: string;
let feedPool: pg.Pool;
let a: TenantSeed;
let b: TenantSeed;
let authA: Record<string, string>;
let authB: Record<string, string>;
const logLines: string[] = [];

beforeAll(async () => {
  setTenancyMode('multi');
  h = await startApi({
    env: {
      ...FULL_PRODUCTION,
      RELAY_HOSTED_DEMO: 'false',
      RELAY_TENANCY: 'multi',
      RELAY_DEMO_TOKEN: '',
      RELAY_DEMO_TOKEN_DISABLED: 'true',
    },
    eventStream: { pollMs: 25, recheckMs: 200, heartbeatMs: 60_000, maxStreams: 8 },
    logger: createLogger({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
  });
  feedPool = createPool(
    {
      connectionString: h.tdb.url,
      max: 2,
      applicationName: 'relay-api:feed',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  ({ a, b } = await seedTwoTenants(h.tdb.pool, { a: 'fresh' }));
  // The fixture's placeholder data keys would keep each store shut; a webhook's secret is
  // sealed under a real key made on first use.
  // One transaction: a connection and its current version point at each other.
  const c = await h.tdb.pool.connect();
  try {
    await c.query('BEGIN');
    for (const table of ['connection_versions', 'connections', 'secrets', 'workspace_keys']) {
      await c.query(`DELETE FROM ${table} WHERE workspace_id = ANY($1)`, [
        [a.workspaceId, b.workspaceId],
      ]);
    }
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  authA = await sessionFor(h.db, a.userId, a.workspaceId);
  authB = await sessionFor(h.db, b.userId, b.workspaceId);
  base = await h.app.listen({ host: '127.0.0.1', port: 0 });
}, 60_000);

afterAll(async () => {
  setTenancyMode('single');
  await feedPool.end();
  await h.close();
});

async function trigger(t: TenantSeed, auth: Record<string, string>): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/workflows/${t.workflowId}/trigger`,
    headers: { ...auth, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

async function endpoint(auth: Record<string, string>, host: string): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/webhooks',
    headers: { ...auth, ...JSON_TYPE },
    payload: JSON.stringify({ url: `https://${host}/hook`, event_types: [...WEBHOOK_EVENT_TYPES] }),
  });
  expect(res.statusCode, res.body).toBe(201);
  return WebhookWithSecret.parse(JSON.parse(res.body)).id;
}

/** The runs behind the deliveries the api lists for `id`, read from the rows it names. */
async function deliveredRuns(auth: Record<string, string>, id: string): Promise<string[]> {
  const res = await h.app.inject({
    method: 'GET',
    url: `/webhooks/${id}/deliveries`,
    headers: auth,
  });
  expect(res.statusCode, res.body).toBe(200);
  const ids = WebhookDeliveryList.parse(JSON.parse(res.body)).deliveries.map((d) => d.id);
  const rows = await h.tdb.pool.query<{ run_id: string }>(
    `SELECT DISTINCT payload->'data'->>'run_id' AS run_id
       FROM webhook_deliveries WHERE id = ANY($1) ORDER BY 1`,
    [ids],
  );
  return rows.rows.map((r) => r.run_id);
}

const feedRepos = (ex: Parameters<typeof createRepositories>[0]) => ({
  ...createRepositories(ex),
  webhookDerive: createWebhookDeriveRepository(ex),
});

/** The change feed with the webhook deriver, as main.ts runs it; ticked by hand. */
function relay() {
  const db = createDb(feedPool);
  return createChangeFeedRelay<ReturnType<typeof feedRepos>>({
    uow: createUnitOfWork(db, feedRepos),
    events: createRunEventRepository(db),
    consumers: [createWebhookDeriver()],
    pollMs: 20,
    batchSize: 50,
    retention: { olderThanSeconds: 3_600, everyMs: 60_000, batch: 100 },
    log: { warn: () => undefined, error: () => undefined },
  });
}

/** Ticks until the deriver's cursor has passed every event of `runIds`. */
async function untilFeedPasses(r: ReturnType<typeof relay>, runIds: string[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    await r.tick();
    const res = await h.tdb.pool.query<{ behind: number }>(
      `SELECT count(*)::int AS behind
         FROM run_event_cursors c, run_events e
        WHERE c.name = $1 AND e.run_id = ANY($2) AND (c.xact_id, c.event_id) < (e.xact_id, e.id)`,
      [WEBHOOK_CONSUMER, runIds],
    );
    if (res.rows[0]?.behind === 0) return;
    if (Date.now() > deadline) throw new Error('the feed did not pass the runs');
    await sleep(25);
  }
}

const LogLine = z.looseObject({ workspace_id: z.string().optional() });

/** Strings only B's data holds; none may reach A's channels. */
const markersOfB = (): string[] => [b.orgId, b.workspaceId, b.userId, b.workflowId, b.runId];

describe('side-channel suite, run events', { shuffle: false }, () => {
  const bRuns: string[] = [];

  it("REQ-762: A's SSE stream carries A's new run and none of B's, though B runs before and after", async () => {
    const s = await openStream(base, authA);
    expect(s.status).toBe(200);
    bRuns.push(await trigger(b, authB));
    const mine = await trigger(a, authA);
    bRuns.push(await trigger(b, authB));
    // B's last run lands after A's in the feed, so once a later A run shows, B's had its chance.
    const marker = await trigger(a, authA);
    await s.until((f) => runsOf(f).some((m) => m.run_id === marker));
    s.close();
    const seen = runsOf(s.frames);
    expect(seen.map((m) => m.run_id)).toContain(mine);
    expect(seen.filter((m) => m.workflow_id !== a.workflowId)).toEqual([]);
    const raw = s.frames.map((f) => f.data).join('\n');
    expect(
      markersOfB()
        .concat(bRuns)
        .filter((m) => raw.includes(m)),
    ).toEqual([]);
  });

  it("REQ-762: a stream filtered on B's run or workflow, or resumed from before B's events, shows none of B's", async () => {
    const first = await h.tdb.pool.query<{ xact_id: string; id: string }>(
      'SELECT xact_id::text, id::text FROM run_events WHERE run_id = $1 ORDER BY seq LIMIT 1',
      [bRuns[0]],
    );
    const from = first.rows[0];
    if (from === undefined) throw new Error("B's first run has no event");
    // Resuming from just before B's first event replays the database in A's workspace only.
    const resumed = await openStream(base, {
      ...authA,
      'last-event-id': `${from.xact_id}-${String(BigInt(from.id) - 1n)}`,
    });
    const byRun = await openStream(base, authA, `?run_id=${encodeURIComponent(bRuns[1] ?? '')}`);
    const byFlow = await openStream(
      base,
      authA,
      `?workflow_id=${encodeURIComponent(b.workflowId)}`,
    );
    for (const s of [resumed, byRun, byFlow]) expect(s.status).toBe(200);
    bRuns.push(await trigger(b, authB));
    const marker = await trigger(a, authA);
    await resumed.until((f) => runsOf(f).some((m) => m.run_id === marker));
    // The filtered streams can't show A's marker; give the tail a few polls past it.
    await sleep(300);
    for (const s of [resumed, byRun, byFlow]) s.close();
    expect(runsOf(resumed.frames).filter((m) => m.workflow_id !== a.workflowId)).toEqual([]);
    expect(runsOf(byRun.frames)).toEqual([]);
    expect(runsOf(byFlow.frames)).toEqual([]);
  });

  it("REQ-762: A's change-feed webhook derives deliveries for A's runs only, and B's for B's", async () => {
    const r = relay();
    await r.initializeCursor(WEBHOOK_CONSUMER);
    const hookA = await endpoint(authA, 'a.example.com');
    const hookB = await endpoint(authB, 'b.example.com');
    const aRuns = [await trigger(a, authA), await trigger(a, authA)];
    const more = [await trigger(b, authB), await trigger(b, authB)];
    await untilFeedPasses(r, [...aRuns, ...more]);
    expect(await deliveredRuns(authA, hookA)).toEqual([...aRuns].sort());
    expect(await deliveredRuns(authB, hookB)).toEqual([...more].sort());
    // The rows themselves, past the api's reads: each endpoint's deliveries name its own tenant.
    const rows = await h.tdb.pool.query<{ endpoint_id: string; ws: string }>(
      `SELECT d.endpoint_id, d.payload->'data'->>'workspace_id' AS ws
         FROM webhook_deliveries d WHERE d.endpoint_id IN ($1, $2)`,
      [hookA, hookB],
    );
    for (const row of rows.rows) {
      expect(row.ws, row.endpoint_id).toBe(
        row.endpoint_id === hookA ? a.workspaceId : b.workspaceId,
      );
    }
  });

  it("REQ-762: A's request log lines carry A's workspace and none of B's ids", () => {
    const lines = logLines
      .map((l) => LogLine.parse(JSON.parse(l)))
      .filter((l) => l.workspace_id === a.workspaceId);
    expect(lines.length).toBeGreaterThan(0);
    const raw = lines.map((l) => JSON.stringify(l));
    expect(
      raw.filter((l) =>
        markersOfB()
          .concat(bRuns)
          .some((m) => l.includes(m)),
      ),
    ).toEqual([]);
  });
});
