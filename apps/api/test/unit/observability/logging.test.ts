import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApi, type RelayFastify, type RouteRegistrar } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { withLogFields } from '../../../src/observability/log-context.js';
import { createLogger, REDACTED, type Logger } from '../../../src/observability/logger.js';

const LINE = z.record(z.string(), z.unknown());
const SEEDS = z.object({
  workflows: z.array(z.looseObject({ trigger: z.looseObject({ secret: z.string().optional() }) })),
});

const TOKEN = 't'.repeat(43);
const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
});
const SEEDS_URL = new URL('../../../../../pack/data/seed_workflows.json', import.meta.url);

type Line = Record<string, unknown>;

function capture(level: 'debug' | 'info' = 'info'): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  const logger = createLogger(
    { level },
    { write: (chunk: string) => void lines.push(LINE.parse(JSON.parse(chunk))) },
  );
  return { logger, lines };
}

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
});

function build(logger: Logger): RelayFastify {
  const open: RouteRegistrar = (a) => {
    a.get('/hello', (req) => {
      req.log.info('handler line');
      return { ok: true };
    });
  };
  const secured: RouteRegistrar = (a) => {
    a.get('/secure', () => ({ ok: true }));
  };
  app = buildApi(config, { logger, platformRoutes: [secured], publicRoutes: [open] });
  return app;
}

describe('request id', () => {
  it('REQ-050: echoes a caller id on the response and logs it as request_id', async () => {
    const { logger, lines } = capture();
    const res = await build(logger).inject({
      url: '/hello',
      headers: { 'x-request-id': 'console-1234.abc' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toBe('console-1234.abc');
    const handler = lines.find((l) => l['msg'] === 'handler line');
    expect(handler?.['request_id']).toBe('console-1234.abc');
    expect(lines.filter((l) => 'reqId' in l)).toEqual([]);
  });

  it('REQ-050: generates a UUID when the caller sends none', async () => {
    const { logger } = capture();
    const res = await build(logger).inject({ url: '/hello' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ['a control character', 'abc\u0007def'],
    ['JSON', '{"run_id":"run_x"}'],
    ['an overlong id', 'a'.repeat(129)],
  ])('REQ-050: replaces %s with a fresh id', async (_name, id) => {
    const { logger, lines } = capture();
    const res = await build(logger).inject({ url: '/hello', headers: { 'x-request-id': id } });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(lines)).not.toContain('run_x');
  });

  it.each([
    ['401', { url: '/secure' }, 401],
    ['404', { url: '/nowhere' }, 404],
    ['a malformed URL', { url: '/%zz' }, 400],
  ])('REQ-050: carries the id on a %s error', async (_name, req, status) => {
    const { logger } = capture();
    const res = await build(logger).inject({ ...req, headers: { 'x-request-id': 'err-1' } });
    expect(res.statusCode).toBe(status);
    expect(res.headers['x-request-id']).toBe('err-1');
  });
});

describe('log context', () => {
  it('REQ-027: a line from the root logger inside a request carries request_id once', async () => {
    const { logger, lines } = capture();
    const routes: RouteRegistrar = (a) => {
      a.get('/root', () => {
        logger.info('root line');
        return { ok: true };
      });
    };
    app = buildApi(config, { logger, platformRoutes: [], publicRoutes: [routes] });
    await app.inject({ url: '/root', headers: { 'x-request-id': 'amb-1' } });
    expect(lines.find((l) => l['msg'] === 'root line')?.['request_id']).toBe('amb-1');
    const raw: string[] = [];
    const child = createLogger(
      { level: 'info' },
      { write: (chunk: string) => void raw.push(chunk) },
    ).child({ request_id: 'bound' });
    withLogFields({ request_id: 'ambient' }, () => {
      child.info('bound line');
    });
    expect(raw[0]?.match(/"request_id"/g)).toHaveLength(1);
    expect(raw[0]).toContain('"bound"');
  });
});

describe('redaction', () => {
  it('REQ-021: seed definitions logged two levels deep at debug leak no secret', () => {
    const { logger, lines } = capture('debug');
    const seeds = SEEDS.parse(JSON.parse(readFileSync(SEEDS_URL, 'utf8')));
    const secrets = seeds.workflows.flatMap((w) =>
      w.trigger.secret === undefined ? [] : [w.trigger.secret],
    );
    expect(secrets.length).toBeGreaterThan(0);
    for (const definition of seeds.workflows) {
      logger.debug({ definition }, 'one level');
      logger.debug({ run: { definition } }, 'two levels');
      logger.debug({ run: { snapshot: definition } }, 'snapshot');
    }
    const out = JSON.stringify(lines);
    for (const secret of secrets) expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it('REQ-021: header and config secrets are redacted', () => {
    const { logger, lines } = capture();
    logger.info({
      req: { headers: { authorization: 'Bearer tok-a', 'x-relay-secret': 'whsec-a' } },
      upstream: { headers: { authorization: 'Bearer tok-b' } },
      config: { aiApiKey: 'sk-a', relayDemoToken: 'tok-c' },
      ai: { apiKey: 'sk-b' },
      database: { password: 'pw-a' },
    });
    const out = JSON.stringify(lines);
    for (const s of ['tok-a', 'whsec-a', 'tok-b', 'sk-a', 'tok-c', 'sk-b', 'pw-a']) {
      expect(out).not.toContain(s);
    }
  });
});
