// The admin plane's usage summary, against the real schema (REQ-530 part two).
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createAdminController } from '../../src/controllers/admin-controller.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { createCaptureAdmin } from '../../src/repositories/capture-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { PrismFastify } from '../../src/routes/chat-routes.js';
import type { GatewayService } from '../../src/services/gateway-service.js';
import { createRequestLogService } from '../../src/services/request-log-service.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

const TOKEN = 'admin-' + 'u'.repeat(40);
const unused: GatewayService = { chat: () => Promise.reject(new Error('not called')) };

let db: PrismDb;
let app: PrismFastify;
let k1: string;
let k2: string;

interface Seed {
  readonly id: string;
  readonly at: string;
  readonly key: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly status?: number;
  readonly cost: bigint;
  readonly charged?: bigint | null;
  readonly charge?: string | null;
  readonly cache?: string | null;
  readonly cacheHit?: boolean;
  readonly fallback?: boolean;
  readonly tokens?: readonly [number, number] | null;
}

async function seed(rows: readonly Seed[]): Promise<void> {
  for (const r of rows) {
    await db.pool.query(
      `INSERT INTO prism.requests (id, key_id, alias, provider, model, status, prompt_tokens,
         completion_tokens, cost_micros, fallback, latency_ms, cache_hit, cache, charged_micros,
         charge_status, created_at)
       VALUES ($1, $2, 'fast', $3, $4, $5, $6, $7, $8, $9, 10, $10, $11, $12, $13, $14)`,
      [
        r.id,
        r.key,
        r.provider,
        r.model,
        r.status ?? 200,
        r.tokens === null ? null : (r.tokens?.[0] ?? 10),
        r.tokens === null ? null : (r.tokens?.[1] ?? 5),
        r.cost.toString(),
        r.fallback ?? false,
        r.cacheHit ?? r.cache === 'hit',
        r.cache ?? null,
        r.charged === undefined ? r.cost.toString() : (r.charged?.toString() ?? null),
        r.charge === undefined ? 'settled' : r.charge,
        r.at,
      ],
    );
  }
}

beforeAll(async () => {
  db = await createPrismDb();
  k1 = (await db.seedKey('pk_usage_one_' + 'a'.repeat(32))).id;
  k2 = (await db.seedKey('pk_usage_two_' + 'b'.repeat(32))).id;
  app = buildApp({
    logger: pino({ level: 'silent' }),
    chat: createChatController(unused),
    admin: createAdminController(
      TOKEN,
      createRequestLogService(createRequestRepository(db.pool)),
      createCaptureAdmin(db.pool),
    ),
  });
  const day = '2026-12-02T';
  await seed([
    {
      id: 'u1',
      at: `${day}01:00:00Z`,
      key: k1,
      model: 'alpha-small',
      provider: 'alpha',
      cost: 100n,
      cache: 'miss',
    },
    {
      id: 'u2',
      at: `${day}02:00:00Z`,
      key: k1,
      model: 'alpha-small',
      provider: 'alpha',
      cost: 0n,
      charge: 'none',
      charged: 0n,
      cache: 'hit',
      tokens: [10, 5],
    },
    {
      id: 'u3',
      at: `${day}03:00:00Z`,
      key: k1,
      model: 'beta-small',
      provider: 'beta',
      cost: 9_007_199_254_740_993n,
      charged: 500n,
      fallback: true,
      cache: 'bypass',
    },
    {
      id: 'u4',
      at: `${day}04:00:00Z`,
      key: k2,
      model: 'alpha-large',
      provider: 'alpha',
      cost: 300n,
      charge: 'expired',
      charged: 0n,
    },
    {
      id: 'u5',
      at: `${day}05:00:00Z`,
      key: k2,
      model: null,
      provider: null,
      status: 429,
      cost: 0n,
      charge: 'none',
      charged: 0n,
      tokens: null,
    },
    // Logged before REQ-529: no cache outcome and no charge recorded.
    {
      id: 'u6',
      at: `${day}06:00:00Z`,
      key: k2,
      model: 'alpha-large',
      provider: 'alpha',
      cost: 50n,
      charge: null,
      charged: null,
      cacheHit: true,
    },
    // Outside the window on both ends.
    {
      id: 'u7',
      at: '2026-12-01T23:59:59.999999Z',
      key: k1,
      model: 'alpha-small',
      provider: 'alpha',
      cost: 7n,
    },
    {
      id: 'u8',
      at: '2026-12-03T00:00:00Z',
      key: k1,
      model: 'alpha-small',
      provider: 'alpha',
      cost: 7n,
    },
  ]);
}, 60_000);

afterAll(async () => {
  await app.close();
  await db.drop();
});

const WINDOW = 'from=2026-12-02T00:00:00Z&to=2026-12-03T00:00:00Z';

async function usage(query: string, token = TOKEN) {
  const res = await app.inject({
    method: 'GET',
    url: `/admin/usage?${query}`,
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: res.statusCode, body: res.json<unknown>(), cache: res.headers['cache-control'] };
}

describe('GET /admin/usage', () => {
  it('REQ-530: sums the window per key, costliest first, with totals and the cache hit rate', async () => {
    const { status, body, cache } = await usage(`${WINDOW}&group_by=key`);
    expect(status).toBe(200);
    expect(cache).toBe('no-store');
    expect(body).toEqual({
      from: '2026-12-02T00:00:00Z',
      to: '2026-12-03T00:00:00Z',
      group_by: 'key',
      groups: [
        {
          group: k1,
          requests: 3,
          errors: 0,
          fallbacks: 1,
          cache_hits: 1,
          cache_lookups: 2,
          cache_hit_rate: 0.5,
          prompt_tokens: '30',
          completion_tokens: '15',
          cost_micros: '9007199254741093',
          charged_micros: '600',
        },
        {
          group: k2,
          requests: 3,
          errors: 1,
          fallbacks: 0,
          // u6 was a hit before outcomes were kept: counted as a hit, not in the rate.
          cache_hits: 1,
          cache_lookups: 0,
          cache_hit_rate: null,
          prompt_tokens: '20',
          completion_tokens: '10',
          cost_micros: '350',
          charged_micros: '0',
        },
      ],
      totals: {
        requests: 6,
        errors: 1,
        fallbacks: 1,
        cache_hits: 2,
        cache_lookups: 2,
        cache_hit_rate: 0.5,
        prompt_tokens: '50',
        completion_tokens: '25',
        cost_micros: '9007199254741443',
        charged_micros: '600',
      },
      truncated: false,
    });
  });

  it('REQ-530: groups by model or provider, with calls that had none as a null group', async () => {
    const byModel = await usage(`${WINDOW}&group_by=model`);
    expect(groups(byModel.body)).toEqual([
      ['beta-small', 1],
      ['alpha-large', 2],
      ['alpha-small', 2],
      [null, 1],
    ]);
    const byProvider = await usage(`${WINDOW}&group_by=provider`);
    expect(groups(byProvider.body)).toEqual([
      ['beta', 1],
      ['alpha', 4],
      [null, 1],
    ]);
  });

  it('REQ-530: an empty window has no groups and zero totals', async () => {
    const { body } = await usage('from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z&group_by=key');
    expect(body).toMatchObject({
      groups: [],
      totals: { requests: 0, cost_micros: '0', charged_micros: '0', cache_hit_rate: null },
    });
  });

  it('REQ-530: lists at most 500 groups, costliest first, and says the list was cut', async () => {
    await db.pool.query(
      `INSERT INTO prism.requests (id, model, status, cost_micros, latency_ms, created_at)
       SELECT 'many-' || n, 'm-' || n, 200, n, 1, '2021-06-01T00:00:00Z'
       FROM generate_series(1, 501) AS n`,
    );
    try {
      const { body } = await usage(
        'from=2021-06-01T00:00:00Z&to=2021-06-02T00:00:00Z&group_by=model',
      );
      expect(body).toMatchObject({
        truncated: true,
        totals: { requests: 501, cost_micros: '125751' },
      });
      const list = groups(body);
      expect(list).toHaveLength(500);
      expect(list[0]).toEqual(['m-501', 1]);
      expect(list.at(-1)).toEqual(['m-2', 1]);
    } finally {
      await db.pool.query("DELETE FROM prism.requests WHERE id LIKE 'many-%'");
    }
  });

  it.each([
    ['no window', 'group_by=key'],
    ['no to', 'from=2026-12-02T00:00:00Z&group_by=key'],
    ['no group_by', WINDOW],
    ['a group_by it does not know', `${WINDOW}&group_by=alias`],
    ['to before from', 'from=2026-12-03T00:00:00Z&to=2026-12-02T00:00:00Z&group_by=key'],
    ['more than 92 days', 'from=2026-01-01T00:00:00Z&to=2026-04-03T00:00:00.001Z&group_by=key'],
    ['a local time', 'from=2026-12-02T00:00:00&to=2026-12-03T00:00:00Z&group_by=key'],
    ['an unknown parameter', `${WINDOW}&group_by=key&key_id=x`],
    ['a repeated parameter', `${WINDOW}&group_by=key&group_by=model`],
  ])('REQ-530: refuses %s with 400', async (_name, query) => {
    const { status, body } = await usage(query);
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('REQ-530: a window of exactly 92 days is allowed', async () => {
    const { status } = await usage(
      'from=2026-01-01T00:00:00Z&to=2026-04-03T00:00:00Z&group_by=key',
    );
    expect(status).toBe(200);
  });

  it('REQ-530: the token is checked before the query, so a bad query without it is 401', async () => {
    const { status } = await usage('group_by=nope', 'wrong');
    expect(status).toBe(401);
  });

  it('REQ-530: a wrong token is 401 and reads nothing', async () => {
    const { status, body } = await usage(`${WINDOW}&group_by=key`, 'wrong');
    expect(status).toBe(401);
    expect(body).toEqual({
      error: { code: 'unauthorized', message: 'missing or invalid admin token' },
    });
  });
});

function groups(body: unknown): [unknown, unknown][] {
  const list: unknown =
    typeof body === 'object' && body !== null ? Reflect.get(body, 'groups') : [];
  if (!Array.isArray(list)) return [];
  return list.map((g: unknown) => [
    Reflect.get(Object(g), 'group'),
    Reflect.get(Object(g), 'requests'),
  ]);
}
