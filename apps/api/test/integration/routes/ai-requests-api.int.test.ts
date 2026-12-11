import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AiRequestList,
  API_KEY_SCOPES,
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
import { createGatewayAdmin } from '../../../src/adapters/gateway-admin-client.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const ADMIN_TOKEN = `prism-admin-${'x'.repeat(32)}`;
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const CONTENT_ID = '0b9e4a52-1c3f-4d6e-9a2b-3c4d5e6f7a8b';
const CAPTURE_OFF = {
  enabled: false,
  retention_days: 7,
  updated_at: '2026-12-05T10:00:00.000000Z',
};
const CAPTURE_ON = { enabled: true, retention_days: 7, updated_at: '2026-12-05T11:00:00.000000Z' };
const CONTENT = {
  request_id: CONTENT_ID,
  created_at: '2026-12-05T09:00:00.000001Z',
  messages: [{ role: 'user', content: 'refund order 42' }],
  answer: 'Refund queued.',
};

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
  replayed: false,
};

/** A stand-in for the gateway's admin API: records each call and answers with `reply`. */
interface FakeGateway {
  readonly url: string;
  readonly calls: {
    url: string;
    method: string;
    authorization: string | undefined;
    body: string;
  }[];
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
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      fake.calls.push({
        url: req.url ?? '',
        method: req.method ?? '',
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      });
      fake.reply(req, res);
    });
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

  it('REQ-570: a replayed call is passed on, and a gateway from before the column gives null', async () => {
    const older = Object.fromEntries(Object.entries(ROW).filter(([k]) => k !== 'replayed'));
    gw.reply = (_req, res) => {
      json(res, 200, {
        requests: [{ ...ROW, id: 'req_2', replayed: true, attempts: 0, cost_micros: '0' }, older],
        next_cursor: null,
      });
    };
    const res = await get('/ai/requests');
    expect(res.statusCode, res.body).toBe(200);
    expect(AiRequestList.parse(JSON.parse(res.body)).requests).toEqual([
      { ...ROW, id: 'req_2', replayed: true, attempts: 0, cost_micros: '0' },
      { ...ROW, replayed: null },
    ]);
  });

  it.each([
    ['a cache outcome it does not know', { cache: 'warm' }],
    ['a negative charge', { charged_micros: '-1' }],
    ['a charge status it does not know', { charge_status: 'refunded' }],
    ['replayed that is not a boolean', { replayed: 'yes' }],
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

describe('AI capture and call content API (production, RELAY_AI_GATEWAY on)', () => {
  let h: ApiHarness;
  let gw: FakeGateway;
  beforeAll(async () => {
    gw = await fakeGateway();
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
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
    gw.reply = (req, res) => {
      const url = new URL(req.url ?? '', 'http://gw');
      // Capture is per workspace; a call that doesn't name one is a bug here, not a default.
      if (url.searchParams.get('workspace_id') === null) json(res, 500, {});
      else if (url.pathname === '/admin/capture' && req.method === 'GET')
        json(res, 200, CAPTURE_OFF);
      else if (url.pathname === '/admin/capture')
        json(res, 200, { before: CAPTURE_OFF, after: CAPTURE_ON });
      else if (url.pathname === `/admin/requests/${CONTENT_ID}/content`) json(res, 200, CONTENT);
      else json(res, 404, { error: { code: 'not_found', message: 'no stored content' } });
    };
  });

  const auditRows = async (action: string) =>
    (
      await h.tdb.pool.query<{ actor_id: string | null; target_id: string; summary: unknown }>(
        'SELECT actor_id, target_id, summary FROM audit_events WHERE action = $1 ORDER BY id',
        [action],
      )
    ).rows;

  it('REQ-424: only owners and admins manage capture and read call text; keys get 403, no credential 401', async () => {
    for (const role of ['viewer', 'approver', 'editor'] as const) {
      const headers = await member(h, role);
      for (const [method, url] of [
        ['GET', '/ai/capture'],
        ['GET', `/ai/requests/${CONTENT_ID}/content`],
      ] as const) {
        expect((await h.app.inject({ method, url, headers })).statusCode, `${role} ${url}`).toBe(
          403,
        );
      }
      const put = await h.app.inject({
        method: 'PUT',
        url: '/ai/capture',
        headers: { ...headers, ...JSON_TYPE },
        payload: JSON.stringify({ enabled: true }),
      });
      expect(put.statusCode, role).toBe(403);
    }
    expect(gw.calls).toEqual([]);
    for (const role of ['admin', 'owner'] as const) {
      const res = await h.app.inject({
        method: 'GET',
        url: '/ai/capture',
        headers: await member(h, role),
      });
      expect(res.statusCode, role).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
    }
    // Even a key with every scope can't: capture holds every prompt the workspace sends.
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        name: 'all-scopes',
        scopes: [...API_KEY_SCOPES],
      }),
    });
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    const byKey = await h.app.inject({
      method: 'GET',
      url: '/ai/capture',
      headers: { authorization: `Bearer ${key.key}` },
    });
    expect(byKey.statusCode).toBe(403);
    expect((await h.app.inject({ method: 'GET', url: '/ai/capture' })).statusCode).toBe(401);
  });

  it('REQ-424: a capture change goes to the gateway and leaves one audit row naming who and what', async () => {
    const admin = await member(h, 'admin');
    const before = (await auditRows('ai_capture_changed')).length;
    const res = await h.app.inject({
      method: 'PUT',
      url: '/ai/capture',
      headers: { ...admin, ...JSON_TYPE },
      payload: JSON.stringify({ enabled: true }),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ before: CAPTURE_OFF, after: CAPTURE_ON });
    expect(gw.calls).toEqual([
      expect.objectContaining({
        method: 'PUT',
        url: '/admin/capture?workspace_id=ws_default',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: JSON.stringify({ enabled: true }),
      }),
    ]);
    const rows = await auditRows('ai_capture_changed');
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      target_id: 'ws_default',
      summary: {
        before: { enabled: false, retention_days: 7 },
        after: { enabled: true, retention_days: 7 },
      },
    });
    expect(rows.at(-1)?.actor_id).toMatch(/^usr_/);
  });

  it('REQ-424: 30 days is accepted, and a retention already above 30 is read and kept as it is', async () => {
    const legacy = { ...CAPTURE_OFF, retention_days: 60 };
    gw.reply = (req, res) => {
      if (req.method === 'GET') json(res, 200, legacy);
      else json(res, 200, { before: legacy, after: { ...legacy, enabled: true } });
    };
    const read = await h.app.inject({ method: 'GET', url: '/ai/capture', headers: AUTH });
    expect(read.statusCode, read.body).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({ retention_days: 60 });
    const on = await h.app.inject({
      method: 'PUT',
      url: '/ai/capture',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ enabled: true }),
    });
    expect(on.statusCode, on.body).toBe(200);
    expect(JSON.parse(on.body)).toMatchObject({
      before: { retention_days: 60 },
      after: { enabled: true, retention_days: 60 },
    });
    const thirty = await h.app.inject({
      method: 'PUT',
      url: '/ai/capture',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ retention_days: 30 }),
    });
    expect(thirty.statusCode, thirty.body).toBe(200);
    expect(gw.calls.at(-1)).toMatchObject({ body: JSON.stringify({ retention_days: 30 }) });
  });

  it.each([
    ['no field', {}],
    ['a retention over 30 days', { retention_days: 31 }],
    ['an unknown field', { enabled: true, store_everything: true }],
    ['enabled that is not a boolean', { enabled: 'yes' }],
  ])('REQ-424: refuses a change with %s with 400 and never calls the gateway', async (_n, body) => {
    const res = await h.app.inject({
      method: 'PUT',
      url: '/ai/capture',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify(body),
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(gw.calls).toEqual([]);
  });

  it("REQ-424: the undo of a workspace's first change goes out as a bodiless DELETE naming the workspace and the row's time", async () => {
    let contentType: string | undefined = 'unset';
    gw.reply = (req, res) => {
      contentType = req.headers['content-type'];
      json(res, 200, { removed: true });
    };
    const client = createGatewayAdmin({
      adminUrl: gw.url,
      adminToken: ADMIN_TOKEN,
      timeoutMs: 300,
    });
    const answer = await client.removeCapture('ws_b', '2026-12-05T10:30:00.000000Z');
    expect(answer).toEqual({ kind: 'ok', body: { removed: true } });
    expect(gw.calls).toEqual([
      {
        method: 'DELETE',
        url: '/admin/capture?workspace_id=ws_b&updated_at=2026-12-05T10%3A30%3A00.000000Z',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: '',
      },
    ]);
    // A JSON content type with no body is a 400 from the gateway's parser.
    expect(contentType).toBeUndefined();
  });

  it('REQ-424: a workspace that never changed capture reads as off with no change time', async () => {
    gw.reply = (_req, res) => {
      json(res, 200, { enabled: false, retention_days: 7, updated_at: null });
    };
    const read = await h.app.inject({ method: 'GET', url: '/ai/capture', headers: AUTH });
    expect(read.statusCode, read.body).toBe(200);
    expect(JSON.parse(read.body)).toEqual({ enabled: false, retention_days: 7, updated_at: null });
  });

  it('REQ-424: a content read returns the text uncached and records the read, never the text', async () => {
    const owner = await member(h, 'owner');
    const res = await h.app.inject({
      method: 'GET',
      url: `/ai/requests/${CONTENT_ID}/content`,
      headers: owner,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body)).toEqual(CONTENT);
    const rows = await auditRows('ai_content_read');
    expect(rows.at(-1)).toMatchObject({
      target_id: CONTENT_ID,
      summary: { messages: 1, answered: true },
    });
    expect(JSON.stringify(rows)).not.toContain('refund order 42');
  });

  it("REQ-424: no stored text is 404, an id that isn't a UUID 400 without a gateway call, and neither is audited", async () => {
    const before = (await auditRows('ai_content_read')).length;
    const other = 'f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f';
    const missing = await h.app.inject({
      method: 'GET',
      url: `/ai/requests/${other}/content`,
      headers: AUTH,
    });
    expect(missing.statusCode, missing.body).toBe(404);
    expect(errorOf(missing.body).code).toBe('not_found');
    gw.calls.length = 0;
    const bad = await h.app.inject({
      method: 'GET',
      url: '/ai/requests/..%2Fcapture/content',
      headers: AUTH,
    });
    expect(bad.statusCode).toBe(400);
    expect(gw.calls).toEqual([]);
    expect(await auditRows('ai_content_read')).toHaveLength(before);
  });

  it("REQ-424: the gateway's 400 is the caller's 400 with its message, for a change and for content", async () => {
    gw.reply = (_req, res) => {
      json(res, 400, { error: { code: 'invalid_request', message: 'retention out of range' } });
    };
    const put = await h.app.inject({
      method: 'PUT',
      url: '/ai/capture',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ retention_days: 30 }),
    });
    expect(put.statusCode, put.body).toBe(400);
    expect(errorOf(put.body)).toMatchObject({ message: 'retention out of range' });
    const read = await h.app.inject({
      method: 'GET',
      url: `/ai/requests/${CONTENT_ID}/content`,
      headers: AUTH,
    });
    expect(read.statusCode).toBe(400);
  });

  it.each<[string, (req: IncomingMessage, res: ServerResponse) => void]>([
    [
      'content with a field the contract does not know',
      (_req, res) => {
        json(res, 200, { ...CONTENT, raw_upstream: 'unvetted' });
      },
    ],
    [
      'a bare 404 from a gateway without the route',
      (_req, res) => {
        json(res, 404, { message: 'Route GET:/admin/requests/x/content not found' });
      },
    ],
    [
      'a 401 for our token',
      (_req, res) => {
        json(res, 401, { error: { code: 'unauthorized', message: 'no' } });
      },
    ],
    [
      'a 503',
      (_req, res) => {
        json(res, 503, { error: { code: 'unavailable', message: 'db down' } });
      },
    ],
  ])(
    'REQ-424: a content read where the gateway answers %s is a 500 and no audit row',
    async (_n, reply) => {
      gw.reply = reply;
      const before = (await auditRows('ai_content_read')).length;
      const res = await h.app.inject({
        method: 'GET',
        url: `/ai/requests/${CONTENT_ID}/content`,
        headers: AUTH,
      });
      expect(res.statusCode, res.body).toBe(500);
      expect(errorOf(res.body)).toEqual({ code: 'internal_error', message: 'Internal error' });
      expect(res.body).not.toContain('unvetted');
      expect(await auditRows('ai_content_read')).toHaveLength(before);
    },
  );

  it("REQ-424: a gateway that doesn't answer is a 500 that names nothing, and no change is recorded", async () => {
    gw.reply = () => {
      // Never answers; the 300 ms timeout ends the call.
    };
    const before = (await auditRows('ai_capture_changed')).length;
    const res = await h.app.inject({
      method: 'PUT',
      url: '/ai/capture',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ enabled: true }),
    });
    expect(res.statusCode).toBe(500);
    expect(errorOf(res.body)).toEqual({ code: 'internal_error', message: 'Internal error' });
    expect(await auditRows('ai_capture_changed')).toHaveLength(before);
  });
});

describe('AI request log API off', () => {
  it.each([
    ['graded', {}],
    ['production with RELAY_AI_GATEWAY off', { RELAY_PROFILE: 'production' }],
  ])('REQ-424: under %s the capture and content routes do not exist', async (_name, env) => {
    const h = await startApi({ env });
    try {
      for (const [method, url] of [
        ['GET', '/ai/capture'],
        ['PUT', '/ai/capture'],
        ['GET', `/ai/requests/${CONTENT_ID}/content`],
      ] as const) {
        const r = await h.app.inject({ method, url, headers: AUTH });
        expect(r.statusCode, `${method} ${url}`).toBe(404);
      }
    } finally {
      await h.close();
    }
  });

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
