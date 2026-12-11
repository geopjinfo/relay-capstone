import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { BODY_LIMIT_BYTES, buildApp } from '../../src/app.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import type { GatewayService } from '../../src/services/gateway-service.js';

const silent = pino({ level: 'silent' });
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

function appWith(gateway: GatewayService) {
  const app = buildApp({ logger: silent, chat: createChatController(gateway) });
  apps.push(app);
  return app;
}

const echo: GatewayService = {
  chat: () =>
    Promise.resolve({
      status: 402,
      headers: { 'x-test': '1' },
      body: { error: { code: 'budget_exhausted' } },
    }),
};

describe('http shell', () => {
  it('REQ-121: serves POST /v1/chat/completions with the reply status, headers and body', async () => {
    const res = await appWith(echo).inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(402);
    expect(res.headers['x-test']).toBe('1');
    expect(res.json()).toEqual({ error: { code: 'budget_exhausted' } });
  });

  it('REQ-121: bad JSON is a 400 in the same error shape', async () => {
    const res = await appWith(echo).inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      payload: '{"model":',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it("REQ-121: bad JSON answers a fixed message, never the parser's", async () => {
    const res = await appWith(echo).inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      payload: '{"model": "sk-live-secret',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        code: 'invalid_request',
        type: 'invalid_request_error',
        message: 'the request is malformed or invalid',
      },
    });
  });

  it("REQ-121: too large and wrong content type answer fixed messages, an app's own 4xx keeps its own", async () => {
    const tooLarge = await appWith(echo).inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      payload: 'x'.repeat(BODY_LIMIT_BYTES + 1),
    });
    expect([tooLarge.statusCode, tooLarge.json()]).toEqual([
      413,
      {
        error: {
          code: 'request_too_large',
          type: 'invalid_request_error',
          message: 'the request body is too large',
        },
      },
    ]);
    const wrongType = await appWith(echo).inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/xml' },
      payload: '<model>sk-live-secret</model>',
    });
    expect(wrongType.statusCode).toBe(415);
    expect(wrongType.json()).toMatchObject({
      error: { code: 'invalid_request', message: 'the content type is not supported' },
    });
    const refusing: GatewayService = {
      chat: () =>
        Promise.reject(Object.assign(new Error('model not allowed'), { statusCode: 403 })),
    };
    const refused = await appWith(refusing).inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({
      error: { code: 'invalid_request', message: 'model not allowed' },
    });
  });

  it('REQ-121: an unknown route is a 404, and a crash is a 500 that hides its message', async () => {
    const boom: GatewayService = { chat: () => Promise.reject(new Error('pg password in here')) };
    const app = appWith(boom);
    const missing = await app.inject({ method: 'GET', url: '/v1/models' });
    expect([missing.statusCode, missing.json()]).toEqual([
      404,
      { error: { code: 'not_found', type: 'not_found_error', message: 'no such route' } },
    ]);
    const crash = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(crash.statusCode).toBe(500);
    expect(crash.json()).toEqual({
      error: { code: 'internal', type: 'server_error', message: 'internal error' },
    });
    expect(crash.body).not.toContain('password');
  });

  it('REQ-127: /health answers without a key', async () => {
    const res = await appWith(echo).inject({ method: 'GET', url: '/health' });
    expect([res.statusCode, res.json()]).toEqual([200, { status: 'ok' }]);
  });
});
