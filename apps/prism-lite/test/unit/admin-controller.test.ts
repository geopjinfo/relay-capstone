import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createAdminController } from '../../src/controllers/admin-controller.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import type { GatewayService } from '../../src/services/gateway-service.js';
import type { CaptureAdmin, CaptureChange, CaptureSettingsView } from '../../src/domain/ports.js';
import type { RequestLogService, RequestSearch } from '../../src/services/request-log-service.js';

const TOKEN = 't'.repeat(32);
const unused: GatewayService = { chat: () => Promise.reject(new Error('not called')) };

const VIEW: CaptureSettingsView = {
  enabled: false,
  retentionDays: 7,
  updatedAt: '2026-12-05T10:00:00.000000Z',
};
const REQ_ID = '0b9e4a52-1c3f-4d6e-9a2b-3c4d5e6f7a8b';

function captureFake() {
  const changes: CaptureChange[] = [];
  const asked: string[] = [];
  const scopes: string[] = [];
  let current = VIEW;
  const admin: CaptureAdmin = {
    view(ws) {
      scopes.push(ws);
      return Promise.resolve(current);
    },
    update(ws, change) {
      scopes.push(ws);
      changes.push(change);
      const before = current;
      current = {
        enabled: change.enabled ?? before.enabled,
        retentionDays: change.retentionDays ?? before.retentionDays,
        updatedAt: '2026-12-05T11:00:00.000000Z',
      };
      return Promise.resolve({ before, after: current });
    },
    remove(ws) {
      scopes.push(`remove ${ws}`);
      return Promise.resolve(true);
    },
    content(ws, id) {
      scopes.push(ws);
      asked.push(id);
      return Promise.resolve(
        id === REQ_ID
          ? {
              requestId: id,
              workspaceId: ws,
              createdAt: '2026-12-05T09:00:00.000001Z',
              messages: [{ role: 'user', content: 'refund {"$secret":"[Redacted]"}' }],
              answer: 'ok',
            }
          : undefined,
      );
    },
  };
  const log: RequestLogService = {
    search: () => Promise.reject(new Error('not called')),
    usage: () => Promise.reject(new Error('not called')),
  };
  return { changes, asked, scopes, admin, controller: createAdminController(TOKEN, log, admin) };
}

const BEARER = `Bearer ${TOKEN}`;
const input = (
  opts: { auth?: string | undefined; body?: unknown; id?: string; query?: unknown } = {},
) => ({
  query: opts.query ?? {},
  header: (n: string) => (n === 'authorization' ? opts.auth : undefined),
  ...(opts.body === undefined ? {} : { body: opts.body }),
  ...(opts.id === undefined ? {} : { id: opts.id }),
});

describe('admin capture and content (REQ-424)', () => {
  it('REQ-424: every capture and content route needs the admin token and touches nothing without it', async () => {
    const f = captureFake();
    for (const auth of [undefined, TOKEN, `Bearer ${'u'.repeat(32)}`]) {
      expect((await f.controller.capture(input({ auth }))).status).toBe(401);
      expect((await f.controller.setCapture(input({ auth, body: { enabled: true } }))).status).toBe(
        401,
      );
      expect((await f.controller.content(input({ auth, id: REQ_ID }))).status).toBe(401);
    }
    expect(f.changes).toEqual([]);
    expect(f.asked).toEqual([]);
  });

  it('REQ-424: reads the capture setting and answers a change with before and after', async () => {
    const f = captureFake();
    expect(await f.controller.capture(input({ auth: BEARER }))).toEqual({
      status: 200,
      body: { enabled: false, retention_days: 7, updated_at: VIEW.updatedAt },
    });
    const out = await f.controller.setCapture(input({ auth: BEARER, body: { enabled: true } }));
    expect(out).toEqual({
      status: 200,
      body: {
        before: { enabled: false, retention_days: 7, updated_at: VIEW.updatedAt },
        after: { enabled: true, retention_days: 7, updated_at: '2026-12-05T11:00:00.000000Z' },
      },
    });
    expect(f.changes).toEqual([{ enabled: true }]);
  });

  it('REQ-424: refuses an empty, unknown or out-of-range change with 400 and changes nothing', async () => {
    const f = captureFake();
    for (const body of [
      undefined,
      {},
      { enabled: 'yes' },
      { retention_days: 0 },
      { retention_days: 91 },
      { retention_days: 7.5 },
      { enabled: true, extra: 1 },
      [],
    ]) {
      const out = await f.controller.setCapture(input({ auth: BEARER, body }));
      expect(out.status).toBe(400);
    }
    expect(f.changes).toEqual([]);
  });

  it("REQ-424: returns one call's stored text, 404 when none was kept, 400 for an id that is not a UUID", async () => {
    const f = captureFake();
    expect(await f.controller.content(input({ auth: BEARER, id: REQ_ID }))).toEqual({
      status: 200,
      body: {
        request_id: REQ_ID,
        created_at: '2026-12-05T09:00:00.000001Z',
        messages: [{ role: 'user', content: 'refund {"$secret":"[Redacted]"}' }],
        answer: 'ok',
      },
    });
    const missing = await f.controller.content(
      input({ auth: BEARER, id: 'f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f' }),
    );
    expect(missing.status).toBe(404);
    expect((await f.controller.content(input({ auth: BEARER, id: "1' OR '1'='1" }))).status).toBe(
      400,
    );
    expect(f.asked).toEqual([REQ_ID, 'f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f']);
    // Ids are minted lowercase; an uppercase copy finds the same call.
    const upper = await f.controller.content(input({ auth: BEARER, id: REQ_ID.toUpperCase() }));
    expect(upper.status).toBe(200);
    expect(f.asked.at(-1)).toBe(REQ_ID);
  });

  it('REQ-424: each capture route acts for the workspace it names, and for the default one without a name', async () => {
    const f = captureFake();
    const query = { workspace_id: 'ws_b' };
    await f.controller.capture(input({ auth: BEARER, query }));
    await f.controller.setCapture(input({ auth: BEARER, query, body: { enabled: true } }));
    await f.controller.content(input({ auth: BEARER, query, id: REQ_ID }));
    await f.controller.capture(input({ auth: BEARER }));
    expect(f.scopes).toEqual(['ws_b', 'ws_b', 'ws_b', 'ws_default']);
    for (const bad of [{ workspace_id: '-x' }, { workspace_id: ['a', 'b'] }, { other: '1' }]) {
      expect((await f.controller.capture(input({ auth: BEARER, query: bad }))).status).toBe(400);
      const change = await f.controller.setCapture(
        input({ auth: BEARER, query: bad, body: { enabled: true } }),
      );
      expect(change.status).toBe(400);
      expect(
        (await f.controller.content(input({ auth: BEARER, query: bad, id: REQ_ID }))).status,
      ).toBe(400);
    }
    expect(f.scopes).toHaveLength(4);
  });
});

function recorder() {
  const seen: RequestSearch[] = [];
  const service: RequestLogService = {
    search(q) {
      seen.push(q);
      return Promise.resolve({ requests: [], next_cursor: null });
    },
    usage: () => Promise.reject(new Error('not called')),
  };
  return { seen, controller: createAdminController(TOKEN, service, captureFake().admin) };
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
