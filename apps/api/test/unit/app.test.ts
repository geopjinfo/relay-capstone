import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { ErrorBody, NoBody, TriggerRequest, WebhookBody } from '@relay/contract';
import { HoldCapExceededError } from '@relay/db';
import { DatabaseFailureError } from '@relay/engine';
import {
  BODY_LIMIT_BYTES,
  buildApi,
  containsNul,
  type RelayFastify,
  type RouteRegistrar,
} from '../../src/app.js';
import { loadApiConfig } from '../../src/config.js';

const TOKEN = 't'.repeat(43);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
});

const platform: RouteRegistrar = (app) => {
  app.post('/echo', { schema: { body: TriggerRequest } }, (req) => req.body);
  app.post('/act', { schema: { body: NoBody } }, () => ({ done: true }));
  app.get('/boom', () => {
    throw new Error('secret detail at /internal/path');
  });
  app.get('/teapot', () => {
    throw Object.assign(new Error('echoed input whsec_x'), { statusCode: 404 });
  });
  app.get('/db', () => {
    throw new DatabaseFailureError('connection terminated');
  });
  app.get('/item/:id', () => ({ ok: true }));
  app.get('/held', () => {
    throw new HoldCapExceededError(3_000);
  });
};
const publicRoutes: RouteRegistrar = (app) => {
  app.post('/open', { schema: { body: WebhookBody } }, (req) => ({ keys: Object.keys(req.body) }));
};

let app: RelayFastify | undefined;
function build(): RelayFastify {
  app = buildApi(config, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [platform],
    publicRoutes: [publicRoutes],
  });
  return app;
}
afterEach(async () => {
  await app?.close();
});

function errorOf(body: string): z.infer<typeof ErrorBody>['error'] {
  return ErrorBody.parse(JSON.parse(body)).error;
}

describe('api shell', () => {
  it('REQ-025: platform routes need the bearer token', async () => {
    const api = build();
    const json = { 'content-type': 'application/json' };
    for (const headers of [
      json,
      { ...json, authorization: 'Bearer wrong' },
      { ...json, authorization: TOKEN },
      { ...json, authorization: `Basic ${TOKEN}` },
    ]) {
      const res = await api.inject({
        method: 'POST',
        url: '/echo',
        headers,
        payload: { input: {} },
      });
      expect(res.statusCode).toBe(401);
      expect(errorOf(res.body).code).toBe('unauthorized');
      expect(res.headers['www-authenticate']).toBe('Bearer');
    }
    const ok = await api.inject({
      method: 'POST',
      url: '/echo',
      headers: AUTH,
      payload: { input: {} },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('REQ-025: public routes need no token and ignore a wrong one', async () => {
    const api = build();
    for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
      const res = await api.inject({ method: 'POST', url: '/open', headers, payload: { a: 1 } });
      expect(res.statusCode).toBe(200);
    }
  });

  it('REQ-071: an unknown key in a strict body is a 400 in the contract shape', async () => {
    const res = await build().inject({
      method: 'POST',
      url: '/echo',
      headers: AUTH,
      payload: { input: { anything: { goes: true } }, extra: 1 },
    });
    expect(res.statusCode).toBe(400);
    const error = errorOf(res.body);
    expect(error.code).toBe('invalid_request');
    expect(error.details?.[0]?.path).toBe('body');
  });

  it('REQ-071: open bodies take any JSON object', async () => {
    const res = await build().inject({
      method: 'POST',
      url: '/open',
      payload: { employee_email: 'a@b.c', nested: { x: [1] } },
    });
    expect(JSON.parse(res.body)).toEqual({ keys: ['employee_email', 'nested'] });
  });

  it('REQ-071: a body over the limit is a 413 in the contract shape', async () => {
    const res = await build().inject({
      method: 'POST',
      url: '/open',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ pad: 'x'.repeat(BODY_LIMIT_BYTES) }),
    });
    expect(res.statusCode).toBe(413);
    expect(errorOf(res.body).code).toBe('payload_too_large');
  });

  it('D-091: an empty JSON body and {} are both accepted where no body is expected', async () => {
    const api = build();
    const headers = { ...AUTH, 'content-type': 'application/json' };
    for (const payload of [undefined, '', '  ', '{}']) {
      const res = await api.inject({
        method: 'POST',
        url: '/act',
        headers,
        ...(payload === undefined ? {} : { payload }),
      });
      expect(res.statusCode).toBe(200);
    }
    const res = await api.inject({ method: 'POST', url: '/act', headers, payload: '{"x":1}' });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });

  it('REQ-024: bad JSON, a prototype key and a wrong media type keep the error shape', async () => {
    const api = build();
    const headers = { ...AUTH, 'content-type': 'application/json' };
    const bad = await api.inject({ method: 'POST', url: '/echo', headers, payload: '{"input":' });
    expect(bad.statusCode).toBe(400);
    expect(errorOf(bad.body).code).toBe('invalid_request');
    const proto = await api.inject({
      method: 'POST',
      url: '/open',
      headers: { 'content-type': 'application/json' },
      payload: '{"__proto__":{"polluted":true}}',
    });
    expect(proto.statusCode).toBe(400);
    expect(errorOf(proto.body).code).toBe('invalid_request');
    const text = await api.inject({
      method: 'POST',
      url: '/open',
      headers: { 'content-type': 'text/plain' },
      payload: 'hello',
    });
    expect(text.statusCode).toBe(415);
    expect(errorOf(text.body).code).toBe('unsupported_media_type');
  });

  it('REQ-024: a NUL anywhere in a JSON body is a 400, since Postgres would refuse it as a 500', async () => {
    const api = build();
    const headers = { 'content-type': 'application/json' };
    for (const payload of ['{"a":"x\\u0000y"}', '{"a\\u0000":1}', '{"a":[{"b":["\\u0000"]}]}']) {
      const res = await api.inject({ method: 'POST', url: '/open', headers, payload });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res.body).code).toBe('invalid_request');
    }
    // An escaped backslash before "u0000" is ordinary text.
    const ok = await api.inject({
      method: 'POST',
      url: '/open',
      headers,
      payload: '{"a":"\\\\u0000"}',
    });
    expect(ok.statusCode).toBe(200);
  });

  it('REQ-024: a %00 in the path or query is a 400 before auth, while %2500 is plain text', async () => {
    const api = build();
    for (const url of ['/echo%00', '/open/a%00b', '/nope?x=%00']) {
      const res = await api.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(400);
      expect(errorOf(res.body).code).toBe('invalid_request');
    }
    const plain = await api.inject({ method: 'GET', url: '/nope?x=%2500' });
    expect(plain.statusCode).toBe(404);
  });

  it('REQ-024: a path parameter over the router limit is a 400 that does not echo it', async () => {
    const api = build();
    const id = `secret${'x'.repeat(120)}`;
    const res = await api.inject({ method: 'GET', url: `/item/${id}`, headers: AUTH });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body)).toEqual({
      code: 'invalid_request',
      message: 'A path parameter is too long',
    });
    expect(res.body).not.toContain('secret');
    expect(res.headers['x-request-id']).toBeDefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    const short = await api.inject({ method: 'GET', url: '/item/abc', headers: AUTH });
    expect(short.statusCode).toBe(200);
  });

  it('REQ-071: a deeply nested body is walked without overflowing the stack', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 200_000; i += 1) deep = [deep];
    expect(containsNul(deep)).toBe(false);
  });

  it('REQ-024: unknown routes, unexpected errors and database failures keep the shape', async () => {
    const api = build();
    const badUrl = await api.inject({ method: 'GET', url: '/w/%E0%A4%A' });
    expect(badUrl.statusCode).toBe(400);
    expect(errorOf(badUrl.body)).toEqual({ code: 'invalid_request', message: 'Malformed URL' });
    const missing = await api.inject({ method: 'GET', url: '/nope?x=1' });
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing.body)).toEqual({ code: 'not_found', message: 'No route for GET /nope' });
    const boom = await api.inject({ method: 'GET', url: '/boom', headers: AUTH });
    expect(boom.statusCode).toBe(500);
    expect(errorOf(boom.body)).toEqual({ code: 'internal_error', message: 'Internal error' });
    expect(boom.body).not.toContain('/internal/path');
    const teapot = await api.inject({ method: 'GET', url: '/teapot', headers: AUTH });
    expect(teapot.statusCode).toBe(500);
    expect(teapot.body).not.toContain('whsec_x');
    const db = await api.inject({ method: 'GET', url: '/db', headers: AUTH });
    expect(db.statusCode).toBe(503);
    expect(errorOf(db.body).code).toBe('database_unavailable');
  });

  it('REQ-746: a transaction past the hold cap answers 503 database_busy with Retry-After', async () => {
    const api = build();
    const res = await api.inject({ method: 'GET', url: '/held', headers: AUTH });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(errorOf(res.body).code).toBe('database_busy');
  });
});
