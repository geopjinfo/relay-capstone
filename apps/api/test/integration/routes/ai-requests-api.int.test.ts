import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AiRequestList,
  CreatedApiKey,
  ErrorBody,
  type AiRequestEntry,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const ADMIN_TOKEN = `prism-admin-${'x'.repeat(32)}`;
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const ROW: AiRequestEntry = {
  id: 'req_1',
  created_at: '2026-12-04T10:00:00.123456Z',
  key_id: 'vk_relay',
  route: 'triage',
  connection: 'primary',
  model: 'gpt-x',
  status: 200,
  error_code: null,
  prompt_tokens: 12,
  completion_tokens: 3,
  cost_micros: '9007199254740993',
  fallback: false,
  cache_hit: false,
  latency_ms: 41,
  trace_id: 'tr-1',
  otel_trace_id: null,
  run_id: 'run_abc',
  step_seq: 2,
  cache: 'miss',
  route_reason: null,
  attempts: 1,
  charged_micros: '9007199254740993',
  charge_status: 'settled',
};

/** A stand-in for the gateway's admin API: records each call and answers with `reply`. */
interface FakeGateway {
  readonly url: string;
  readonly calls: { url: string; authorization: string | undefined }[];
  reply: (req: IncomingMessage, res: ServerResponse) => void;
  close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, JSON_TYPE).end(JSON.stringify(body));
};

async function fakeGateway(): Promise<FakeGateway> {
  const fake: Omit<FakeGateway, 'url' | 'close'> = {
    calls: [],
    reply: (_req, res) => {
      json(res, 200, { requests: [ROW], next_cursor: null });
    },
  };
  const server: Server = createServer((req, res) => {
    fake.calls.push({ url: req.url ?? '', authorization: req.headers.authorization });
    fake.reply(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('fake gateway did not bind');
  const { port } = addr;
  return Object.assign(fake, {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  });
}

const userUow = (h: ApiHarness) =>
  createUnitOfWork(h.db, (ex) => ({
    users: createUserRepository(ex),
    access: createAccessRepository(ex, DEFAULT_SCOPE),
    audit: createAuditRepository(ex),
  }));

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: userUow(h),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `ai-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}

describe('AI request log API (production, RELAY_AI_GATEWAY on)', () => {
  let h: ApiHarness;
  let gw: FakeGateway;
  const logs: string[] = [];
  beforeAll(async () => {
    gw = await fakeGateway();
    const sink = new Writable({
      write(chunk: Buffer, _enc, done) {
        logs.push(chunk.toString());
        done();
      },
    });
    h = await startApi({
      logger: pino({ level: 'info' }, sink),
      env: {
        RELAY_PROFILE: 'production',
        // Sessions need a sign-in method on; the role checks drive the api with session rows.
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        AI_GATEWAY_ADMIN_URL: gw.url,
        AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
        AI_GATEWAY_TIMEOUT_MS: '300',
      },
    });
  });
  afterAll(async () => {
    await h.close();
    await gw.close();
  });
  beforeEach(() => {
    gw.calls.length = 0;
    gw.reply = (_req, res) => {
      json(res, 200, { requests: [ROW], next_cursor: null });
    };
  });

  const get = (url: string, headers: Record<string, string> = AUTH) =>
    h.app.inject({ method: 'GET', url, headers });

  it('REQ-419: every workspace role reads the log; API keys get 403 and no credential 401', async () => {
    for (const role of ['viewer', 'approver', 'editor', 'admin', 'owner'] as const) {
      const res = await get('/ai/requests', await member(h, role));
      expect(res.statusCode, role).toBe(200);
    }
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ name: 'ai-reader', scopes: ['runs:read', 'workflows:read'] }),
    });
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    expect((await get('/ai/requests', { authorization: `Bearer ${key.key}` })).statusCode).toBe(
      403,
    );
    expect((await h.app.inject({ method: 'GET', url: '/ai/requests' })).statusCode).toBe(401);
  });

  it('REQ-419: passes the filters and the admin token to the gateway and its page back, uncached', async () => {
    gw.reply = (_req, res) => {
      json(res, 200, { requests: [ROW], next_cursor: 'next-page' });
    };
    const res = await get(
      '/ai/requests?from=2026-12-01T00:00:00Z&to=2026-12-05T00:00:00Z&route=triage&connection=primary' +
        '&model=gpt-x&status=200&fallback=false&trace_id=tr-1&run_id=run_abc&step_seq=2&limit=10&cursor=abc',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(AiRequestList.parse(JSON.parse(res.body))).toEqual({
      requests: [ROW],
      next_cursor: 'next-page',
    });
    expect(gw.calls).toHaveLength(1);
    const call = gw.calls[0];
    expect(call?.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
    const sent = new URL(call?.url ?? '', 'http://x');
    expect(sent.pathname).toBe('/admin/requests');
    expect(Object.fromEntries(sent.searchParams)).toEqual({
      workspace_id: 'ws_default',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-05T00:00:00Z',
      route: 'triage',
      connection: 'primary',
      model: 'gpt-x',
      status: '200',
      fallback: 'false',
      trace_id: 'tr-1',
      run_id: 'run_abc',
      step_seq: '2',
      limit: '10',
      cursor: 'abc',
    });
    // Without a limit the api sends its default, so both sides agree on the page size.
    await get('/ai/requests');
    expect(new URL(gw.calls[1]?.url ?? '', 'http://x').search).toBe(
      '?limit=50&workspace_id=ws_default',
    );
  });

  it('REQ-530: a gateway row from before the reconciliation columns is served with them as null', async () => {
    const older = Object.fromEntries(
      Object.entries(ROW).filter(
        ([k]) =>
          !['cache', 'route_reason', 'attempts', 'charged_micros', 'charge_status'].includes(k),
      ),
    );
    gw.reply = (_req, res) => {
      json(res, 200, { requests: [older], next_cursor: null });
    };
    const res = await get('/ai/requests');
    expect(res.statusCode, res.body).toBe(200);
    expect(AiRequestList.parse(JSON.parse(res.body)).requests).toEqual([
      { ...ROW, cache: null, attempts: null, charged_micros: null, charge_status: null },
    ]);
  });

  it.each([
    ['a cache outcome it does not know', { cache: 'warm' }],
    ['a negative charge', { charged_micros: '-1' }],
    ['a charge status it does not know', { charge_status: 'refunded' }],
  ])('REQ-530: a gateway row with %s is refused as an internal error', async (_name, change) => {
    gw.reply = (_req, res) => {
      json(res, 200, { requests: [{ ...ROW, ...change }], next_cursor: null });
    };
    const res = await get('/ai/requests');
    expect(res.statusCode).toBe(500);
    expect(errorOf(res.body).code).toBe('internal_error');
  });

  it.each([
    ['step_seq without run_id', '?step_seq=2'],
    ['a run id that is not one', '?run_id=wf_x'],
    ['a limit over 200', '?limit=201'],
    ['a step number past its range', '?run_id=run_abc&step_seq=1234567890'],
    ['a cursor over 400 characters', `?cursor=${'a'.repeat(401)}`],
    ['a local time', '?from=2026-01-01T00:00:00'],
    ['a status outside HTTP', '?status=99'],
    ['fallback that is not a boolean', '?fallback=yes'],
    ['an unknown filter', '?prompt=hello'],
  ])('REQ-419: refuses %s with 400 and never calls the gateway', async (_name, query) => {
    const res = await get(`/ai/requests${query}`);
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
    expect(gw.calls).toEqual([]);
  });

  it("REQ-419: the gateway's 400 (a cursor it never issued) is the caller's 400 with its message", async () => {
    gw.reply = (_req, res) => {
      json(res, 400, {
        error: { code: 'invalid_request', message: 'cursor was not issued by this gateway' },
      });
    };
    const res = await get('/ai/requests?cursor=bm90LW91cnM');
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body)).toMatchObject({
      code: 'invalid_request',
      message: 'cursor was not issued by this gateway',
    });
  });

  it.each<[string, string, (req: IncomingMessage, res: ServerResponse) => void]>([
    [
      'refuses our token',
      'status_401',
      (_req, res) => {
        json(res, 401, { error: { code: 'unauthorized', message: 'no' } });
      },
    ],
    [
      'fails',
      'status_500',
      (_req, res) => {
        json(res, 500, { error: { code: 'internal', message: 'db down' } });
      },
    ],
    [
      'answers a shape the api does not know',
      'unexpected_shape',
      (_req, res) => {
        json(res, 200, { requests: [{ ...ROW, prompt: 'leaked text' }], next_cursor: null });
      },
    ],
    [
      'answers text that is not JSON',
      'unparsed_json',
      (_req, res) => {
        res.writeHead(200, JSON_TYPE).end('{"requests": [');
      },
    ],
    [
      'does not answer within the timeout',
      'upstream_timeout',
      () => {
        // Never answers; the api's 300 ms timeout ends the call.
      },
    ],
  ])(
    'REQ-419: when the gateway %s the caller gets a 500 that names neither the gateway nor its token',
    async (_name, reason, reply) => {
      gw.reply = reply;
      logs.length = 0;
      const res = await get('/ai/requests');
      expect(res.statusCode, res.body).toBe(500);
      expect(errorOf(res.body)).toEqual({ code: 'internal_error', message: 'Internal error' });
      expect(res.body).not.toMatch(/gateway/i);
      expect(res.body).not.toContain(gw.url);
      expect(res.body).not.toContain('leaked text');
      expect(res.body).not.toContain('db down');
      const logged = logs.join('');
      expect(logged).toContain('ai gateway request log unavailable');
      expect(logged).toContain(`"reason":"${reason}"`);
      expect(logged).not.toContain(ADMIN_TOKEN);
      expect(logged).not.toContain('leaked text');
    },
  );

  it('REQ-419: the gateway being down answers 500, and the api keeps serving', async () => {
    const down = await startApi({
      database: h.tdb,
      env: {
        RELAY_PROFILE: 'production',
        RELAY_AI_GATEWAY: 'true',
        // Nothing listens on port 9 (discard) on the loopback in CI.
        AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
        AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
      },
    });
    try {
      const res = await down.app.inject({ method: 'GET', url: '/ai/requests', headers: AUTH });
      expect(res.statusCode).toBe(500);
      expect(errorOf(res.body).code).toBe('internal_error');
      expect(
        (await down.app.inject({ method: 'GET', url: '/runs', headers: AUTH })).statusCode,
      ).toBe(200);
    } finally {
      await down.close();
    }
  });
});

describe('AI request log API off', () => {
  it.each([
    ['graded', {}],
    ['production with RELAY_AI_GATEWAY off', { RELAY_PROFILE: 'production' }],
  ])('REQ-419: under %s the route does not exist', async (_name, env) => {
    const h = await startApi({ env });
    try {
      const res = await h.app.inject({ method: 'GET', url: '/ai/requests', headers: AUTH });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
