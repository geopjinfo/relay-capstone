// The gateway's request log search, against the real schema (REQ-419 part two).
import { pino } from 'pino';
import { z } from 'zod';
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

const TOKEN = 'admin-' + 'a'.repeat(40);
const unused: GatewayService = { chat: () => Promise.reject(new Error('not called')) };

let db: PrismDb;
let app: PrismFastify;

interface Seed {
  readonly id: string;
  readonly at: string;
  readonly alias?: string;
  readonly provider?: string;
  readonly status?: number;
  readonly fallback?: boolean;
  readonly key?: string | null;
  readonly trace?: string | null;
}

async function seed(rows: readonly Seed[]): Promise<void> {
  for (const r of rows) {
    await db.pool.query(
      `INSERT INTO prism.requests (id, alias, provider, model, status, error_code, prompt_tokens,
         completion_tokens, cost_micros, fallback, latency_ms, idempotency_key, trace_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 10, 5, 120, $7, 42, $8, $9, $10)`,
      [
        r.id,
        r.alias ?? 'fast',
        r.provider ?? 'alpha',
        `${r.provider ?? 'alpha'}-small`,
        r.status ?? 200,
        (r.status ?? 200) === 200 ? null : 'upstream_unavailable',
        r.fallback ?? false,
        r.key ?? null,
        r.trace ?? null,
        r.at,
      ],
    );
  }
}

beforeAll(async () => {
  db = await createPrismDb();
  app = buildApp({
    logger: pino({ level: 'silent' }),
    chat: createChatController(unused),
    admin: createAdminController(
      TOKEN,
      createRequestLogService(createRequestRepository(db.pool)),
      createCaptureAdmin(db.pool),
    ),
  });
  await seed([
    { id: 'r1', at: '2026-12-01T10:00:00.000001Z', key: 'run_a1:1', trace: 'c'.repeat(32) },
    { id: 'r2', at: '2026-12-01T10:00:00.000002Z', key: 'run_a1:1', trace: 'c'.repeat(32) },
    { id: 'r3', at: '2026-12-01T11:00:00Z', key: 'run_a1:2', provider: 'beta', fallback: true },
    { id: 'r4', at: '2026-12-02T09:00:00Z', key: 'runXa1:3', alias: 'smart', status: 502 },
    { id: 'r5', at: '2026-12-03T09:00:00Z', key: 'not-a-step-key', alias: 'smart' },
    { id: 'r6', at: '2026-12-03T10:00:00Z' },
  ]);
}, 60_000);

afterAll(async () => {
  await app.close();
  await db.drop();
});

async function search(query: string) {
  const res = await app.inject({
    method: 'GET',
    url: `/admin/requests${query}`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  return { status: res.statusCode, body: Page.parse(res.json()) };
}

const Page = z.object({
  requests: z.array(z.looseObject({ id: z.string() })),
  next_cursor: z.string().nullable(),
});
type Page = z.infer<typeof Page>;

const ids = (body: Page): string[] => body.requests.map((r) => r.id);

describe('GET /admin/requests', () => {
  it('REQ-411: filters the workspace before constructing pages and keeps legacy rows in the default view', async () => {
    try {
      await db.pool.query(`
        INSERT INTO prism.requests (id, workspace_id, status, latency_ms, created_at)
        VALUES ('ws-a-old', 'ws_a', 200, 1, '2026-12-04T08:00:00Z'),
               ('ws-a-new', 'ws_a', 200, 1, '2026-12-04T09:00:00Z'),
               ('ws-b-newer', 'ws_b', 200, 1, '2026-12-04T10:00:00Z')
      `);
      const page = await search('?workspace_id=ws_a&limit=1');
      expect(ids(page.body)).toEqual(['ws-a-new']);
      expect(page.body.next_cursor).not.toBeNull();
      const next = await search(`?workspace_id=ws_a&limit=1&cursor=${page.body.next_cursor ?? ''}`);
      expect(ids(next.body)).toEqual(['ws-a-old']);
      expect(next.body.next_cursor).toBeNull();
      expect(ids((await search('?workspace_id=ws_default&limit=1')).body)).toEqual(['r6']);
      expect(ids((await search('?limit=1')).body)).toEqual(['ws-b-newer']);
    } finally {
      await db.pool.query(
        "DELETE FROM prism.requests WHERE id IN ('ws-a-old', 'ws-a-new', 'ws-b-newer')",
      );
    }
  });

  it('REQ-419: lists newest first with the route, connection, usage and step link, and no content', async () => {
    const { status, body } = await search('');
    expect(status).toBe(200);
    expect(ids(body)).toEqual(['r6', 'r5', 'r4', 'r3', 'r2', 'r1']);
    expect(body.next_cursor).toBeNull();
    const r3 = body.requests[3];
    expect(r3).toEqual({
      id: 'r3',
      created_at: '2026-12-01T11:00:00.000000Z',
      key_id: null,
      route: 'fast',
      connection: 'beta',
      model: 'beta-small',
      status: 200,
      error_code: null,
      prompt_tokens: 10,
      completion_tokens: 5,
      cost_micros: '120',
      fallback: true,
      cache_hit: false,
      latency_ms: 42,
      trace_id: null,
      otel_trace_id: null,
      run_id: 'run_a1',
      step_seq: 2,
      // Logged before REQ-529's columns: not recorded.
      cache: null,
      route_reason: null,
      attempts: null,
      charged_micros: null,
      charge_status: null,
      // Logged before REQ-570's column: the default, not a replay.
      replayed: false,
    });
    // A key that isn't {run_id}:{step_seq} links to no step.
    const r5 = body.requests[1];
    expect(r5).toMatchObject({ run_id: null, step_seq: null });
  });

  it('REQ-530, REQ-570: a row shows how the cache treated it, its route reason, attempts, the charge and a replay', async () => {
    await db.pool.query(
      `INSERT INTO prism.requests (id, alias, status, cost_micros, latency_ms, created_at, cache,
         route_reason, attempts, charged_micros, charge_status, replayed)
       VALUES ('r7', 'auto', 200, 9007199254740993, 5, '2026-11-01T00:00:00Z', 'miss',
         'reasoning words', 2, 9007199254740992, 'settled', false),
         ('r8', 'fast', 200, 0, 1, '2026-11-01T00:00:01Z', 'bypass', NULL, 0, 0, 'none', true)`,
    );
    try {
      const { body } = await search('?to=2026-11-02T00:00:00Z');
      expect(body.requests).toEqual([
        expect.objectContaining({ id: 'r8', cost_micros: '0', attempts: 0, replayed: true }),
        expect.objectContaining({
          id: 'r7',
          replayed: false,
          cost_micros: '9007199254740993',
          cache: 'miss',
          route_reason: 'reasoning words',
          attempts: 2,
          // A string, like cost_micros, so no JSON number rounds it.
          charged_micros: '9007199254740992',
          charge_status: 'settled',
        }),
      ]);
    } finally {
      await db.pool.query("DELETE FROM prism.requests WHERE id IN ('r7', 'r8')");
    }
  });

  it("REQ-419: run_id finds every call of the run's steps, and step_seq narrows to one step", async () => {
    // `_` in run_ is a LIKE wildcard; runXa1 must not match run_a1.
    expect(ids((await search('?run_id=run_a1')).body)).toEqual(['r3', 'r2', 'r1']);
    expect(ids((await search('?run_id=run_a1&step_seq=1')).body)).toEqual(['r2', 'r1']);
    expect(ids((await search(`?trace_id=${'c'.repeat(32)}`)).body)).toEqual(['r2', 'r1']);
  });

  it('REQ-419: filters combine with AND over time, route, connection, model, status and fallback', async () => {
    const q = (s: string) => search(s).then((r) => ids(r.body));
    expect(await q('?from=2026-12-01T11:00:00Z&to=2026-12-03T09:00:00Z')).toEqual(['r4', 'r3']);
    expect(await q('?route=smart')).toEqual(['r5', 'r4']);
    expect(await q('?route=smart&status=502')).toEqual(['r4']);
    expect(await q('?connection=beta&fallback=true')).toEqual(['r3']);
    expect(await q('?model=alpha-small&fallback=false&route=fast')).toEqual(['r6', 'r2', 'r1']);
  });

  it('REQ-419: pages with an opaque cursor that keeps microsecond order', async () => {
    const first = await search('?limit=2');
    expect(ids(first.body)).toEqual(['r6', 'r5']);
    const seen: string[] = [];
    let cursor = first.body.next_cursor;
    while (cursor !== null) {
      const page = await search(`?limit=2&cursor=${encodeURIComponent(cursor)}`);
      seen.push(...ids(page.body));
      cursor = page.body.next_cursor;
    }
    // r1 and r2 are a microsecond apart: a millisecond cursor would skip or repeat one.
    expect(seen).toEqual(['r4', 'r3', 'r2', 'r1']);
  });

  it('REQ-419: a well-shaped but impossible cursor or time is 400, not 500', async () => {
    const forged = Buffer.from(JSON.stringify(['2026-13-45T25:61:61.000000Z', 'x'])).toString(
      'base64url',
    );
    for (const q of [`?cursor=${forged}`, '?from=0000-01-01T00:00:00Z']) {
      const res = await app.inject({
        method: 'GET',
        url: `/admin/requests${q}`,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(res.statusCode, q).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
  });

  it('REQ-419: a wrong or missing token is 401 and reads nothing', async () => {
    const wrong = await app.inject({
      method: 'GET',
      url: '/admin/requests',
      headers: { authorization: `Bearer admin-${'b'.repeat(40)}` },
    });
    expect(wrong.statusCode).toBe(401);
    const bare = await app.inject({ method: 'GET', url: '/admin/requests' });
    expect(bare.statusCode).toBe(401);
    expect(bare.json()).toEqual({
      error: { code: 'unauthorized', message: 'missing or invalid admin token' },
    });
  });
});
