import {
  closeRedis,
  createRedisEventBus,
  openRedis,
  type RedisConnection,
  type RedisEventBus,
} from '@relay/adapters-redis';
import { TriggerResponse } from '@relay/contract';
import {
  createPostgresEventBus,
  createRepositories,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  type RunEvent,
} from '@relay/db';
import type { EventBus } from '@relay/platform';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { eventBusContract } from '../../../../../test/harness/platform-contract.js';
import { startValkey, type Valkey } from '../../../../../test/harness/valkey.js';
import { runEventCodec } from '../../../src/adapters/run-event-codec.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { openStream, runsOf } from '../../support/sse.js';

const quiet = { warn: () => undefined, info: () => undefined };

let valkey: Valkey;
const clients: RedisConnection[] = [];
const buses: RedisEventBus<RunEvent>[] = [];

async function connect(name: string): Promise<RedisConnection> {
  const client = openRedis({ url: valkey.url, name, onError: () => undefined });
  clients.push(client);
  await vi.waitFor(() => {
    expect(client.isReady).toBe(true);
  });
  return client;
}

async function fanOut(instanceId: string, keyPrefix: string, onFallback = () => undefined) {
  const publisher = await connect(`${instanceId}-cmd`);
  const subscriber = await connect(`${instanceId}-feed`);
  return (postgres: EventBus<RunEvent>): EventBus<RunEvent> => {
    const bus = createRedisEventBus({
      source: postgres,
      publisher,
      subscriber,
      codec: runEventCodec,
      instanceId,
      pollMs: 25,
      keyPrefix,
      log: quiet,
      onFallback,
    });
    buses.push(bus);
    bus.start();
    return bus;
  };
}

beforeAll(async () => {
  valkey = await startValkey();
}, 120_000);

afterAll(async () => {
  await Promise.all(buses.map((b) => b.stop()));
  for (const c of clients) closeRedis(c);
  await valkey.stop();
});

describe('GET /events with the run feed on Redis (RELAY_ADAPTERS=redis)', () => {
  let one: ApiHarness;
  let two: ApiHarness;
  let base: string;
  const twoFallbacks = vi.fn();

  beforeAll(async () => {
    const env = { RELAY_PROFILE: 'production' };
    const eventStream = { pollMs: 25, recheckMs: 200, heartbeatMs: 60_000, maxStreams: 4 };
    one = await startApi({ env, eventStream, fanOutEvents: await fanOut('api-1', 'sse:') });
    await one.seed();
    two = await startApi({
      env,
      eventStream,
      database: one.tdb,
      fanOutEvents: await fanOut('api-2', 'sse:', twoFallbacks),
    });
    base = await two.app.listen({ host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    await two.close();
    await one.close();
  });

  async function trigger(): Promise<string> {
    const res = await one.app.inject({
      method: 'POST',
      url: '/workflows/wf_slow_fulfillment/trigger',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: JSON.stringify({ input: { order_id: 'ord_redis' } }),
    });
    return TriggerResponse.parse(JSON.parse(res.body)).run_id;
  }

  it('REQ-587a: a run started on one replica reaches a stream on another through the Redis feed', async () => {
    const s = await openStream(base, AUTH);
    expect(s.status).toBe(200);
    const runId = await trigger();
    await s.until((f) => runsOf(f).some((m) => m.run_id === runId));
    expect(runsOf(s.frames).find((m) => m.run_id === runId)).toMatchObject({
      seq: 1,
      from_status: null,
      to_status: 'queued',
    });
    // Once the stream's cursor is in what replica two heard, its tail stops reading Postgres.
    await vi.waitFor(async () => {
      twoFallbacks.mockClear();
      await new Promise((r) => setTimeout(r, 100));
      expect(twoFallbacks).not.toHaveBeenCalled();
    });
    const next = await trigger();
    await s.until((f) => runsOf(f).some((m) => m.run_id === next));
    expect(twoFallbacks).not.toHaveBeenCalled();
    s.close();
  });
});

describe('REQ-587a: Redis event bus contract over the Postgres feed', () => {
  let h: ApiHarness;
  let wf: string;
  beforeAll(async () => {
    h = await startApi();
    wf = await insertWorkflow(h.tdb.pool);
  });
  afterAll(async () => {
    await h.close();
  });

  eventBusContract(() => {
    const kysely = h.db;
    const scoped = createUnitOfWork(kysely, createRepositories, {
      workspaceId: DEFAULT_WORKSPACE_ID,
    });
    const postgres = createPostgresEventBus(kysely, scoped);
    let bus: EventBus<RunEvent> = postgres;
    const ready = fanOut(`contract-${String(Date.now())}`, `contract${String(Date.now())}:`).then(
      (wrap) => {
        bus = wrap(postgres);
      },
    );
    const lazy: EventBus<RunEvent> = {
      head: () => ready.then(() => bus.head()),
      after: (p, l) => ready.then(() => bus.after(p, l)),
      replay: (p, l) => ready.then(() => bus.replay(p, l)),
      exists: (p) => ready.then(() => bus.exists(p)),
    };
    return {
      bus: lazy,
      async publish() {
        const pool = h.tdb.pool;
        const runIds = [
          await insertQueuedRun(pool, { workflowId: wf, input: { private: 'example' } }),
          await insertQueuedRun(pool, { workflowId: wf }),
        ];
        const foreignRunId = await insertQueuedRun(pool, { workflowId: wf });
        await pool.query(`UPDATE run_events SET workspace_id = 'ws_other' WHERE run_id = $1`, [
          foreignRunId,
        ]);
        return { runIds, foreignRunId };
      },
    };
  });
});
