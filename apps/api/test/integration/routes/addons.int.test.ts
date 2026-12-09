import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DemoAddons,
  DemoChatResponse,
  DemoCompileResponse,
  DemoVisitor,
  ErrorBody,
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

// REQ-653: the add-ons on the caller's own key, through a stand-in for Prism-lite's byok key.
// The stand-in answers like the gateway and records what reached it.

// Split so the secret scan doesn't read a fixture as a real key.
const VISITOR_KEY = ['sk', 'visitor-key-0123456789abcdef'].join('-');
const GATEWAY_KEY = 'g'.repeat(40);
const MODELS = 'openai/gpt-4o-mini,openrouter/meta-llama/llama-3.1-8b-instruct';
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const DRAFT = {
  kind: 'workflow',
  explanation: 'Gated refund.',
  workflow: {
    trigger: { type: 'webhook' },
    entry: 'gate',
    limits: { max_steps: 10 },
    nodes: [
      {
        id: 'gate',
        type: 'approval',
        params: { message: 'Refund {{trigger.body.order_id}}?' },
        next: 'refund',
      },
      {
        id: 'refund',
        type: 'order_action',
        params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
        next: null,
      },
    ],
  },
};

interface Seen {
  readonly headers: IncomingHttpHeaders;
  readonly body: z.infer<typeof ChatBody>;
}
const ChatBody = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
});
const seen: Seen[] = [];
let upstreamStatus = 200;
let gateway: Server;
let h: ApiHarness;
const logLines: string[] = [];
let address = 0;

function startGateway(): Promise<string> {
  gateway = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const body = ChatBody.parse(JSON.parse(raw));
      seen.push({ headers: req.headers, body });
      if (upstreamStatus !== 200) {
        res.writeHead(upstreamStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `bad key ${VISITOR_KEY.slice(0, 12)}` } }));
        return;
      }
      const compiling = body.messages.some((m) => m.role === 'system');
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-prism-provider': 'openai',
        'x-prism-cost-usd': '0.000123',
      });
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: { content: compiling ? JSON.stringify(DRAFT) : 'Hello from the model.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 5 },
        }),
      );
    });
  });
  return new Promise((resolve) => {
    gateway.listen(0, '127.0.0.1', () => {
      const addr = gateway.address();
      if (addr === null || typeof addr === 'string') throw new Error('fake gateway did not bind');
      resolve(`http://127.0.0.1:${String(addr.port)}/v1`);
    });
  });
}

async function visitor(): Promise<DemoVisitor> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/demo/visitors',
    remoteAddress: `198.51.100.${String((address += 1))}`,
  });
  expect(res.statusCode, res.body).toBe(201);
  return DemoVisitor.parse(JSON.parse(res.body));
}

/** A signed-in member with `role`, given a session row directly (login is REQ-211's test). */
async function member(role: WorkspaceRole): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `addons-${randomUUID()}@example.com`,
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

const call = (
  url: string,
  auth: Record<string, string>,
  payload: unknown,
  key: string | null = VISITOR_KEY,
  remoteAddress = '203.0.113.7',
) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: { ...auth, ...JSON_TYPE, ...(key === null ? {} : { 'x-relay-provider-key': key }) },
    payload: JSON.stringify(payload),
    remoteAddress,
  });

beforeAll(async () => {
  const url = await startGateway();
  h = await startApi({
    logger: pino(
      { level: 'debug' },
      new Writable({
        write(chunk: Buffer, _enc, done) {
          logLines.push(chunk.toString('utf8'));
          done();
        },
      }),
    ),
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_HOSTED_DEMO: 'true',
      RELAY_DEMO_VISITORS_PER_HOUR: '50',
      RELAY_BYOK: 'true',
      RELAY_BYOK_GATEWAY_URL: url,
      RELAY_BYOK_GATEWAY_KEY: GATEWAY_KEY,
      RELAY_BYOK_MODELS: MODELS,
      RELAY_BYOK_CALLS_PER_HOUR: '3',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
  await new Promise((resolve) => gateway.close(resolve));
});

describe('add-ons on the caller own key (REQ-653)', () => {
  it('REQ-653: a visitor sees the offered models and limits', async () => {
    const v = await visitor();
    const res = await h.app.inject({
      method: 'GET',
      url: '/demo/addons',
      headers: { authorization: `Bearer ${v.token}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(DemoAddons.parse(JSON.parse(res.body))).toEqual({
      models: MODELS.split(','),
      compiler: true,
      gateway: true,
      prompt_max: 2_000,
      calls_per_hour: 3,
    });
  });

  it('REQ-653: a visitor chat goes through the gateway byok key with the key in one header, and the answer says who served it', async () => {
    const v = await visitor();
    seen.length = 0;
    const res = await call(
      '/demo/addons/chat',
      { authorization: `Bearer ${v.token}` },
      { prompt: 'Say hello', model: 'openai/gpt-4o-mini' },
      VISITOR_KEY,
      '203.0.113.20',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = DemoChatResponse.parse(JSON.parse(res.body));
    expect(body).toMatchObject({
      answer: 'Hello from the model.',
      provider: 'openai',
      model: 'openai/gpt-4o-mini',
      cost_usd: '0.000123',
      prompt_tokens: 12,
      completion_tokens: 5,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    expect(seen[0]?.headers['x-prism-provider-key']).toBe(VISITOR_KEY);
    expect(seen[0]?.body.model).toBe('openai/gpt-4o-mini');
    // Nothing the api logged carries the key.
    expect(logLines.join('\n')).not.toContain(VISITOR_KEY);
  });

  it('REQ-653: a visitor compile returns the draft and saves nothing', async () => {
    const v = await visitor();
    const before = await h.db.selectFrom('workflows').select('id').execute();
    const res = await call(
      '/demo/addons/compile',
      { authorization: `Bearer ${v.token}` },
      { description: 'Refund an order once someone approves it', model: 'openai/gpt-4o-mini' },
      VISITOR_KEY,
      '203.0.113.21',
    );
    expect(res.statusCode, res.body).toBe(200);
    const body = DemoCompileResponse.parse(JSON.parse(res.body));
    if (!('definition' in body)) throw new Error('expected a draft');
    expect(body.definition.id).toMatch(/^wf_nl_/);
    expect(body.definition.nodes.map((n) => n.id)).toEqual(['gate', 'refund']);
    const after = await h.db.selectFrom('workflows').select('id').execute();
    expect(after).toHaveLength(before.length);
  });

  it('REQ-653: a missing or malformed key, or a model off the list, is refused before any call', async () => {
    const v = await visitor();
    const auth = { authorization: `Bearer ${v.token}` };
    seen.length = 0;
    const missing = await call(
      '/demo/addons/chat',
      auth,
      { prompt: 'hi', model: 'openai/gpt-4o-mini' },
      null,
    );
    expect(missing.statusCode).toBe(400);
    expect(errorOf(missing.body).code).toBe('provider_key_required');
    const spaced = await call(
      '/demo/addons/chat',
      auth,
      { prompt: 'hi', model: 'openai/gpt-4o-mini' },
      'has a space',
    );
    expect(errorOf(spaced.body).code).toBe('provider_key_required');
    expect(spaced.body).not.toContain('has a space');
    const offList = await call('/demo/addons/chat', auth, { prompt: 'hi', model: 'openai/gpt-5' });
    expect(offList.statusCode).toBe(400);
    expect(errorOf(offList.body).message).toContain('openai/gpt-4o-mini');
    const long = await call('/demo/addons/chat', auth, {
      prompt: 'x'.repeat(2_001),
      model: 'openai/gpt-4o-mini',
    });
    expect(long.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it('REQ-653: the hourly limit counts per visitor and per address, and answers 429 with Retry-After', async () => {
    const auth = { authorization: `Bearer ${(await visitor()).token}` };
    const body = { prompt: 'hi', model: 'openai/gpt-4o-mini' };
    for (let i = 0; i < 3; i += 1) {
      expect(
        (await call('/demo/addons/chat', auth, body, VISITOR_KEY, `192.0.2.${String(i + 1)}`))
          .statusCode,
      ).toBe(200);
    }
    const fourth = await call('/demo/addons/chat', auth, body, VISITOR_KEY, '192.0.2.99');
    expect(fourth.statusCode).toBe(429);
    expect(Number(fourth.headers['retry-after'])).toBeGreaterThan(0);
    // A fresh visitor from an address that's used up is refused too.
    const other = { authorization: `Bearer ${(await visitor()).token}` };
    for (let i = 0; i < 2; i += 1) {
      await call('/demo/addons/chat', other, body, VISITOR_KEY, '192.0.2.50');
    }
    const fresh = { authorization: `Bearer ${(await visitor()).token}` };
    await call('/demo/addons/chat', fresh, body, VISITOR_KEY, '192.0.2.50');
    const spread = await call(
      '/demo/addons/chat',
      { authorization: `Bearer ${(await visitor()).token}` },
      body,
      VISITOR_KEY,
      '192.0.2.50',
    );
    expect(spread.statusCode).toBe(429);
  });

  it('REQ-653: a provider refusal is a 502 that quotes nothing the provider sent back and is never cached', async () => {
    const auth = { authorization: `Bearer ${(await visitor()).token}` };
    upstreamStatus = 422;
    try {
      const res = await call(
        '/demo/addons/chat',
        auth,
        { prompt: 'hi', model: 'openai/gpt-4o-mini' },
        VISITOR_KEY,
        '203.0.113.30',
      );
      expect(res.statusCode).toBe(502);
      expect(errorOf(res.body).code).toBe('model_upstream_failed');
      expect(errorOf(res.body).message).toContain('provider refused');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).not.toContain(VISITOR_KEY.slice(0, 12));
    } finally {
      upstreamStatus = 200;
    }
    expect(logLines.join('\n')).not.toContain(VISITOR_KEY.slice(0, 12));
  });

  it('REQ-653: a gateway 401 or 403 is reported as a server set-up fault, not blamed on the visitor key', async () => {
    const auth = { authorization: `Bearer ${(await visitor()).token}` };
    for (const status of [401, 403]) {
      upstreamStatus = status;
      try {
        const res = await call(
          '/demo/addons/chat',
          auth,
          { prompt: 'hi', model: 'openai/gpt-4o-mini' },
          VISITOR_KEY,
          `203.0.113.${String(40 + status - 400)}`,
        );
        expect(res.statusCode).toBe(502);
        expect(errorOf(res.body).message).toContain('not set up right');
      } finally {
        upstreamStatus = 200;
      }
    }
    expect(logLines.join('\n')).toContain('refused by the gateway');
    expect(logLines.join('\n')).not.toContain(VISITOR_KEY.slice(0, 12));
  });

  it('REQ-653: a signed-in editor has the same add-ons; a viewer and an API key do not', async () => {
    const editor = await member('editor');
    const chat = await call(
      '/addons/chat',
      editor,
      { prompt: 'hi', model: 'openai/gpt-4o-mini' },
      VISITOR_KEY,
      '203.0.113.40',
    );
    expect(chat.statusCode, chat.body).toBe(200);
    const compile = await call(
      '/addons/compile',
      editor,
      { description: 'Refund an order once someone approves it', model: 'openai/gpt-4o-mini' },
      VISITOR_KEY,
      '203.0.113.41',
    );
    expect(compile.statusCode, compile.body).toBe(200);
    const viewer = await member('viewer');
    const refused = await call('/addons/chat', viewer, {
      prompt: 'hi',
      model: 'openai/gpt-4o-mini',
    });
    expect(refused.statusCode).toBe(403);
    const list = await h.app.inject({ method: 'GET', url: '/addons', headers: viewer });
    expect(list.statusCode).toBe(403);
  });

  it('REQ-653: the visitor routes refuse anyone without a visitor token', async () => {
    const res = await call('/demo/addons/chat', AUTH, {
      prompt: 'hi',
      model: 'openai/gpt-4o-mini',
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('add-ons off (REQ-653)', () => {
  it('REQ-653: without RELAY_BYOK neither route set exists', async () => {
    const off = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_HOSTED_DEMO: 'true' } });
    try {
      const res = await off.app.inject({ method: 'GET', url: '/addons', headers: AUTH });
      expect(res.statusCode).toBe(404);
      const v = DemoVisitor.parse(
        JSON.parse(
          (
            await off.app.inject({
              method: 'POST',
              url: '/demo/visitors',
              remoteAddress: '198.51.100.250',
            })
          ).body,
        ),
      );
      const demo = await off.app.inject({
        method: 'GET',
        url: '/demo/addons',
        headers: { authorization: `Bearer ${v.token}` },
      });
      expect(demo.statusCode).toBe(404);
    } finally {
      await off.close();
    }
  });
});
