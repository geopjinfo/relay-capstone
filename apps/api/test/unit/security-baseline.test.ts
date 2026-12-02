import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, NoBody, TriggerRequest } from '@relay/contract';
import { buildApi, formatBytes, SECURITY_HEADERS, type RelayFastify } from '../../src/app.js';
import { loadApiConfig, type ApiConfig } from '../../src/config.js';
import { CONSOLE_CSP_STRICT } from '../../src/console.js';
import { DOCS_CSP_STRICT } from '../../src/docs.js';
import { SMALL_BODY_BYTES } from '../../src/routes/body-limits.js';
import {
  DOCS_PERMISSION,
  permissionFor,
  ROUTE_PERMISSIONS,
} from '../../src/routes/route-scopes.js';

const TOKEN = 't'.repeat(43);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const BASE = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
};
// Keys and sessions off, so the api builds without their stores, and the demo token on to reach it.
const PRODUCTION = {
  ...BASE,
  RELAY_PROFILE: 'production',
  RELAY_API_KEYS: 'false',
  RELAY_DEMO_TOKEN_DISABLED: 'false',
};

let app: RelayFastify | undefined;
const lines: string[] = [];
function build(config: ApiConfig, consoleDir?: string): RelayFastify {
  lines.length = 0;
  app = buildApi(config, {
    ...(consoleDir === undefined ? {} : { consoleDir }),
    logger: pino({ level: 'info' }, { write: (l: string) => lines.push(l) }),
    platformRoutes: [
      (a) => {
        a.get('/item', () => ({ ok: true }));
      },
    ],
    publicRoutes: [
      (a) => {
        a.post('/small', { bodyLimit: SMALL_BODY_BYTES, schema: { body: NoBody } }, () => ({
          ok: true,
        }));
        a.post('/big', { schema: { body: TriggerRequest } }, () => ({ ok: true }));
        a.get('/whoami', (req) => ({ ip: req.ip, protocol: req.protocol }));
      },
    ],
  });
  return app;
}
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const SECURITY_NAMES = Object.keys(SECURITY_HEADERS);

describe('security headers', () => {
  it('REQ-269: production sends HSTS, framing, COOP, CORP and a deny-all CSP on every response', async () => {
    const api = build(loadApiConfig(PRODUCTION));
    const answers = await Promise.all([
      api.inject({ method: 'GET', url: '/item', headers: AUTH }),
      api.inject({ method: 'GET', url: '/item' }),
      api.inject({ method: 'GET', url: '/nowhere' }),
      api.inject({ method: 'GET', url: '/%E0%A4%A' }),
    ]);
    expect(answers.map((r) => r.statusCode)).toEqual([200, 401, 404, 400]);
    for (const res of answers) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(res.headers[name], `${name} on ${String(res.statusCode)}`).toBe(value);
      }
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
  });

  it('REQ-269 REQ-276: /docs keeps its own CSP under the security headers, with base-uri none', async () => {
    const api = build(loadApiConfig({ ...PRODUCTION, RELAY_DOCS_AUTH: 'false' }));
    for (const url of ['/docs/', '/docs/json']) {
      const res = await api.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-security-policy'], url).toBe(DOCS_CSP_STRICT);
      expect(DOCS_CSP_STRICT).toContain("base-uri 'none'");
      expect(res.headers['strict-transport-security'], url).toBe(
        SECURITY_HEADERS['strict-transport-security'],
      );
    }
  });

  describe('with the console build', () => {
    let root = '';
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'relay-headers-'));
      mkdirSync(join(root, 'assets'), { recursive: true });
      writeFileSync(join(root, 'index.html'), '<!doctype html><title>Relay</title>');
      writeFileSync(join(root, 'assets', 'app-1a2b.js'), 'console.log(1)');
    });
    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('REQ-269 REQ-276: the console keeps its own CSP under the security headers, with object-src none', async () => {
      const api = build(loadApiConfig(PRODUCTION), root);
      for (const url of ['/console', '/console/', '/console/assets/app-1a2b.js']) {
        const res = await api.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(url === '/console' ? 301 : 200);
        expect(res.headers['content-security-policy'], url).toBe(CONSOLE_CSP_STRICT);
        expect(res.headers['x-frame-options'], url).toBe(SECURITY_HEADERS['x-frame-options']);
      }
    });
  });

  it('REQ-269 REQ-276: production platform answers are never cached, and the API CSP forbids a base', async () => {
    const api = build(loadApiConfig(PRODUCTION));
    const res = await api.inject({ method: 'GET', url: '/item', headers: AUTH });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toContain("base-uri 'none'");
  });

  it('REQ-269: graded sends only the v1 headers', async () => {
    const api = build(loadApiConfig(BASE));
    for (const url of ['/item', '/nowhere']) {
      const res = await api.inject({ method: 'GET', url, headers: AUTH });
      for (const name of SECURITY_NAMES) expect(res.headers[name], name).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
  });

  it('REQ-269: the flag can turn the headers off under production', async () => {
    const api = build(loadApiConfig({ ...PRODUCTION, RELAY_SECURITY_HEADERS: 'false' }));
    const res = await api.inject({ method: 'GET', url: '/item', headers: AUTH });
    for (const name of SECURITY_NAMES) expect(res.headers[name], name).toBeUndefined();
  });
});

describe('/docs behind auth', () => {
  it('REQ-269: production /docs, its JSON and its files need a credential, with the v1 401 otherwise', async () => {
    const api = build(loadApiConfig(PRODUCTION));
    for (const url of ['/docs', '/docs/', '/docs/json', '/docs/static/index.html']) {
      const res = await api.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(401);
      expect(ErrorBody.parse(JSON.parse(res.body)).error).toEqual({
        code: 'unauthorized',
        message: 'Missing or invalid bearer token',
      });
      const wrong = await api.inject({
        method: 'GET',
        url,
        headers: { authorization: 'Bearer nope' },
      });
      expect(wrong.statusCode, url).toBe(401);
    }
    const json = await api.inject({ method: 'GET', url: '/docs/json', headers: AUTH });
    expect(json.statusCode).toBe(200);
    expect(JSON.parse(json.body)).toMatchObject({ openapi: '3.1.0' });
  });

  it('REQ-269: every /docs route takes the read-only flags permission, outside the platform table', () => {
    expect(DOCS_PERMISSION.action).toBe('flags:read');
    for (const url of ['/docs', '/docs/', '/docs/json', '/docs/yaml', '/docs/static/*']) {
      expect(permissionFor('GET', url), url).toBe(DOCS_PERMISSION);
      expect(permissionFor('HEAD', url), url).toBe(DOCS_PERMISSION);
    }
    expect(permissionFor('POST', '/docs/json')).toBeNull();
    expect(permissionFor('GET', '/docsx')).toBeNull();
    expect(Object.keys(ROUTE_PERMISSIONS).some((k) => k.includes('/docs'))).toBe(false);
  });

  it('REQ-269: graded /docs stays public', async () => {
    const api = build(loadApiConfig(BASE));
    expect((await api.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(200);
  });
});

describe('body limits', () => {
  it("REQ-269: a body over its route's limit is a 413 that names the limit", async () => {
    const api = build(loadApiConfig(PRODUCTION));
    const small = await api.inject({
      method: 'POST',
      url: '/small',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ pad: 'x'.repeat(SMALL_BODY_BYTES) }),
    });
    expect(small.statusCode).toBe(413);
    expect(ErrorBody.parse(JSON.parse(small.body)).error).toEqual({
      code: 'payload_too_large',
      message: 'Body is over the 8 KiB limit',
    });
    // The same body is fine on a route with the 1 MiB default.
    const big = await api.inject({
      method: 'POST',
      url: '/big',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ input: { pad: 'x'.repeat(SMALL_BODY_BYTES) } }),
    });
    expect(big.statusCode).toBe(200);
  });

  it('REQ-269: graded keeps the v1 1 MiB limit and names it', async () => {
    const api = build(loadApiConfig(BASE));
    const res = await api.inject({
      method: 'POST',
      url: '/big',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ input: { pad: 'x'.repeat(1_048_576) } }),
    });
    expect(res.statusCode).toBe(413);
    expect(ErrorBody.parse(JSON.parse(res.body)).error).toEqual({
      code: 'payload_too_large',
      message: 'Body is over the 1 MiB limit',
    });
  });

  it('REQ-269: limits print as MiB, KiB or bytes', () => {
    expect(formatBytes(1_048_576)).toBe('1 MiB');
    expect(formatBytes(8_192)).toBe('8 KiB');
    expect(formatBytes(1_000)).toBe('1000 bytes');
  });
});

describe('trusted proxies', () => {
  const forwarded = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };

  it('REQ-269: forwarded headers are believed only from a listed proxy', async () => {
    const trusted = build(
      loadApiConfig({ ...PRODUCTION, RELAY_TRUSTED_PROXIES: '10.0.0.0/8, 127.0.0.1' }),
    );
    const res = await trusted.inject({ method: 'GET', url: '/whoami', headers: forwarded });
    expect(JSON.parse(res.body)).toEqual({ ip: '203.0.113.9', protocol: 'https' });
    await trusted.close();

    const other = build(loadApiConfig({ ...PRODUCTION, RELAY_TRUSTED_PROXIES: '10.0.0.0/8' }));
    const spoofed = await other.inject({ method: 'GET', url: '/whoami', headers: forwarded });
    expect(JSON.parse(spoofed.body)).toEqual({ ip: '127.0.0.1', protocol: 'http' });
  });

  it('REQ-269: by default no proxy is trusted', async () => {
    const api = build(loadApiConfig(PRODUCTION));
    const res = await api.inject({ method: 'GET', url: '/whoami', headers: forwarded });
    expect(JSON.parse(res.body)).toEqual({ ip: '127.0.0.1', protocol: 'http' });
  });
});
