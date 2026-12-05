import { describe, expect, it } from 'vitest';
import type { VirtualKey } from '../../src/domain/keys.js';
import { createGatewayService, type ChatRequest } from '../../src/services/gateway-service.js';
import {
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  scriptedUpstream,
  VKEY,
} from '../support/fakes.js';

const HARD = 'Explain why two-phase commit blocks when the coordinator fails.';
const EASY = 'What is the capital of Australia?';

const SHOWCASE: VirtualKey = {
  ...VKEY,
  allowedModels: ['auto', 'fast', 'smart'],
  policy: { origin: 'showcase', maxRetries: 0, semanticCache: false, stream: false },
};

function request(content: string, over: Partial<ChatRequest> = {}): ChatRequest {
  const messages = [{ role: 'user', content }];
  return {
    apiKey: KEY,
    model: 'auto',
    messages,
    maxTokens: 100,
    body: { messages, temperature: 0 },
    deadlineMs: undefined,
    idempotencyKey: undefined,
    traceId: undefined,
    otelTraceId: undefined,
    ...over,
  };
}

function setup(key: VirtualKey, results = [ok()]) {
  const upstream = scriptedUpstream(results);
  const meter = fakeMeter();
  const requests = memoryLog();
  const infos: { fields: Readonly<Record<string, unknown>>; msg: string }[] = [];
  const gateway = createGatewayService(
    {
      attemptTimeoutMs: 1_000,
      minAttemptMs: 100,
      defaultMaxTokens: 256,
      holdGraceMs: 30_000,
      cacheTtlMs: 60_000,
    },
    {
      keys: fakeKeys({ [KEY]: key }),
      meter,
      upstream,
      requests,
      cache: fakeCache(),
      log: {
        // Only the route decision; each upstream attempt logs its own line too (REQ-522).
        info: (fields, msg) => {
          if (msg !== 'upstream attempt') infos.push({ fields, msg });
        },
        warn: () => undefined,
      },
      newId: () => 'req-1',
      now: () => 0,
    },
  );
  return { gateway, upstream, meter, requests, infos };
}

function code(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const e: unknown = body.error;
  return typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined;
}

describe('REQ-527: model auto in the gateway', () => {
  it.each([
    [HARD, 'smart', 'alpha-large'],
    [EASY, 'fast', 'alpha-small'],
  ])('REQ-527: auto sends %j to %s', async (prompt, alias, model) => {
    const { gateway, upstream, requests } = setup(SHOWCASE);
    const reply = await gateway.chat(request(prompt));
    expect(reply.status).toBe(200);
    expect(upstream.calls[0]?.target.model).toBe(model);
    expect(reply.headers['x-prism-route-reason']).toMatch(new RegExp(`^${alias} score=`));
    // The log row keeps what the caller asked for; the model column shows where it went.
    expect(requests.rows[0]).toMatchObject({ alias: 'auto', model, status: 200 });
  });

  it('REQ-527: the decision is logged with its reason and never the prompt', async () => {
    const { gateway, infos } = setup(SHOWCASE);
    const reply = await gateway.chat(request(HARD));
    expect(infos).toHaveLength(1);
    expect(infos[0]?.msg).toBe('auto route');
    expect(infos[0]?.fields).toMatchObject({
      request_id: 'req-1',
      key_id: SHOWCASE.id,
      route_alias: 'smart',
      route_reason: reply.headers['x-prism-route-reason'],
    });
    expect(JSON.stringify(infos)).not.toContain('coordinator');
  });

  it('REQ-529: the log row keeps the route reason, and a named alias logs none', async () => {
    const auto = setup(SHOWCASE);
    const reply = await auto.gateway.chat(request(HARD));
    expect(auto.requests.rows[0]?.routeReason).toBe(reply.headers['x-prism-route-reason']);
    expect(auto.requests.rows[0]?.routeReason).toEqual(expect.any(String));
    const named = setup(SHOWCASE);
    await named.gateway.chat({ ...request(HARD), model: 'fast' });
    expect(named.requests.rows[0]?.routeReason).toBeNull();
  });

  it('REQ-527: a relay key is refused auto even if it lists it, before any hold or call', async () => {
    const { gateway, upstream, meter, infos } = setup({
      ...VKEY,
      allowedModels: ['auto', 'fast', 'smart'],
    });
    const reply = await gateway.chat(request(HARD));
    expect([reply.status, code(reply.body)]).toEqual([403, 'model_not_allowed']);
    expect(reply.headers['x-prism-route-reason']).toBeUndefined();
    expect([upstream.calls.length, meter.admits.length, infos.length]).toEqual([0, 0, 0]);
  });

  it('REQ-527: a showcase key allowing both tiers may use auto without listing it', async () => {
    const { gateway, upstream } = setup({ ...SHOWCASE, allowedModels: ['fast', 'smart'] });
    const reply = await gateway.chat(request(HARD));
    expect(reply.status).toBe(200);
    expect(upstream.calls[0]?.target.model).toBe('alpha-large');
  });

  it('REQ-527: a showcase key with one tier and no auto on its list is refused', async () => {
    const { gateway, upstream } = setup({ ...SHOWCASE, allowedModels: ['fast'] });
    const reply = await gateway.chat(request(EASY));
    expect([reply.status, code(reply.body)]).toEqual([403, 'model_not_allowed']);
    expect(reply.headers['x-prism-route-reason']).toBeUndefined();
    expect(upstream.calls).toHaveLength(0);
  });

  it('REQ-527: auto never reaches an alias the key does not allow, and says why', async () => {
    const { gateway, upstream, meter } = setup({ ...SHOWCASE, allowedModels: ['auto', 'fast'] });
    const reply = await gateway.chat(request(HARD));
    expect([reply.status, code(reply.body)]).toEqual([403, 'model_not_allowed']);
    expect(JSON.stringify(reply.body)).toContain('model smart (auto chose it)');
    expect(reply.headers['x-prism-route-reason']).toMatch(/^smart /);
    expect([upstream.calls.length, meter.admits.length]).toEqual([0, 0]);
  });

  it('REQ-527: a call that names its alias gets no route header and no routing log', async () => {
    const { gateway, upstream, infos } = setup(SHOWCASE);
    const reply = await gateway.chat(request(HARD, { model: 'fast' }));
    expect(reply.status).toBe(200);
    expect(reply.headers['x-prism-route-reason']).toBeUndefined();
    expect(upstream.calls[0]?.target.model).toBe('alpha-small');
    expect(infos).toHaveLength(0);
  });

  it('REQ-527: a cached answer for auto is the one stored under the alias it chose', async () => {
    const { gateway, upstream } = setup(SHOWCASE, [ok('first')]);
    const opts = { cacheAllowed: true };
    await gateway.chat(request(EASY, opts));
    const again = await gateway.chat(request(EASY, { ...opts, model: 'fast' }));
    expect(again.headers['x-prism-cache']).toBe('hit');
    expect(upstream.calls).toHaveLength(1);
  });
});
