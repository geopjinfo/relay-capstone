import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createAdminController } from '../../src/controllers/admin-controller.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import type { GatewayService } from '../../src/services/gateway-service.js';
import type { RequestLogService, RequestSearch } from '../../src/services/request-log-service.js';

const TOKEN = 't'.repeat(32);
const unused: GatewayService = { chat: () => Promise.reject(new Error('not called')) };

function recorder() {
  const seen: RequestSearch[] = [];
  const service: RequestLogService = {
    search(q) {
      seen.push(q);
      return Promise.resolve({ requests: [], next_cursor: null });
    },
    usage: () => Promise.reject(new Error('not called')),
  };
  return { seen, controller: createAdminController(TOKEN, service) };
}

const call = (c: ReturnType<typeof recorder>['controller'], query: unknown, auth?: string) =>
  c.requests({ query, header: (n) => (n === 'authorization' ? auth : undefined) });

describe('admin controller', () => {
  it('REQ-419: needs the admin token as a bearer credential before it reads anything', async () => {
    const { seen, controller } = recorder();
    for (const auth of [undefined, '', TOKEN, `Bearer ${TOKEN}x`, `Bearer ${'u'.repeat(32)}`]) {
      const out = await call(controller, {}, auth);
      expect(out.status).toBe(401);
    }
    expect(seen).toEqual([]);
    expect((await call(controller, {}, `Bearer ${TOKEN}`)).status).toBe(200);
    expect(seen).toEqual([{ limit: 50 }]);
  });

  it('REQ-419: parses filters and refuses unknown or malformed ones with 400', async () => {
    const { seen, controller } = recorder();
    const ok = await call(
      controller,
      {
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-02T00:00:00.123456Z',
        route: 'fast',
        connection: 'alpha',
        model: 'alpha-small',
        status: '502',
        fallback: 'true',
        trace_id: 'abc',
        run_id: 'run_a-1',
        step_seq: '3',
        limit: '200',
      },
      `Bearer ${TOKEN}`,
    );
    expect(ok.status).toBe(200);
    expect(seen[0]).toEqual({
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00.123456Z',
      route: 'fast',
      connection: 'alpha',
      model: 'alpha-small',
      status: 502,
      fallback: true,
      traceId: 'abc',
      runId: 'run_a-1',
      stepSeq: 3,
      limit: 200,
    });
    for (const bad of [
      { prompt: 'x' },
      { limit: '0' },
      { limit: '201' },
      { status: '99' },
      { fallback: 'yes' },
      { from: 'yesterday' },
      { run_id: 'run_%' },
      { step_seq: '1' },
      { run_id: 'run_a', step_seq: '0' },
      { cursor: 'not-ours' },
      { route: ['a', 'b'] },
    ]) {
      const out = await call(controller, bad, `Bearer ${TOKEN}`);
      expect(out.status, JSON.stringify(bad)).toBe(400);
      expect(out.body).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect(seen).toHaveLength(1);
  });

  it('REQ-419: without an admin token the gateway serves no admin route', async () => {
    const app = buildApp({ logger: pino({ level: 'silent' }), chat: createChatController(unused) });
    const res = await app.inject({
      method: 'GET',
      url: '/admin/requests',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
