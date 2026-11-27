import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApi, type RelayFastify, type RouteRegistrar } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createApiMetrics, type ApiMetrics } from '../../../src/observability/metrics.js';
import {
  startMetricsServer,
  type MetricsServer,
} from '../../../src/observability/metrics-server.js';

const TOKEN = 't'.repeat(43);
const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
});
const log = pino({ level: 'silent' });

let app: RelayFastify | undefined;
let server: MetricsServer | undefined;
afterEach(async () => {
  await app?.close();
  await server?.close();
  app = undefined;
  server = undefined;
});

function build(metrics: ApiMetrics): RelayFastify {
  const routes: RouteRegistrar = (a) => {
    a.get('/runs/:id', () => ({ ok: true }));
  };
  app = buildApi(config, { logger: log, platformRoutes: [routes], publicRoutes: [], metrics });
  return app;
}

function metrics(): ApiMetrics {
  return createApiMetrics({ pool: () => ({ total: 2, idle: 1, waiting: 0 }) });
}

describe('api metrics', () => {
  it('REQ-082: labels requests by route template, never the raw path', async () => {
    const m = metrics();
    const api = build(m);
    const auth = { authorization: `Bearer ${TOKEN}` };
    await api.inject({ url: '/runs/run_aaaa', headers: auth });
    await api.inject({ url: '/runs/run_bbbb', headers: auth });
    await api.inject({ url: '/runs/run_cccc' });
    await api.inject({ url: '/nowhere/run_dddd' });
    const text = await m.registry.metrics();
    expect(text).toContain(
      'http_server_request_duration_seconds_count{route="/runs/:id",method="GET",status_code="200"} 2',
    );
    expect(text).toContain(
      'http_server_request_duration_seconds_count{route="/runs/:id",method="GET",status_code="401"} 1',
    );
    expect(text).toContain(
      'http_server_request_duration_seconds_count{route="unmatched",method="GET",status_code="404"} 1',
    );
    expect(text).not.toMatch(/run_(aaaa|bbbb|cccc|dddd)/);
  });

  it('REQ-082: an unknown method is one series, not one per method', async () => {
    const m = metrics();
    m.observeRequest('unmatched', 'BREW', 404, 0.001);
    expect(await m.registry.metrics()).toContain('method="other"');
  });

  it('REQ-082: exposes the pool gauge and default process metrics', async () => {
    const text = await metrics().registry.metrics();
    expect(text).toContain('relay_db_pool_connections{state="total"} 2');
    expect(text).toContain('# TYPE process_cpu_user_seconds_total counter');
  });

  it('REQ-061: /metrics is on its own listener, not the api routes', async () => {
    const m = metrics();
    const api = build(m);
    const res = await api.inject({
      url: '/metrics',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(404);
    server = await startMetricsServer(m.registry, { host: '127.0.0.1', port: 0 }, log);
    const scrape = await fetch(`http://127.0.0.1:${String(server.port)}/metrics`);
    expect(scrape.status).toBe(200);
    expect(await scrape.text()).toContain('# TYPE http_server_request_duration_seconds histogram');
  });
});
