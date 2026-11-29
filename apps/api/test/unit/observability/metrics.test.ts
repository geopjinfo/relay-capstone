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

function metrics(approvalsPending = () => Promise.resolve(4)): ApiMetrics {
  return createApiMetrics({
    pool: () => ({ total: 2, idle: 1, waiting: 0 }),
    approvalsPending,
    log,
  });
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

  it('REQ-209: relay_approvals_pending is read at scrape time', async () => {
    let pending = 1;
    const m = metrics(() => Promise.resolve(pending));
    expect(await m.registry.metrics()).toContain('relay_approvals_pending 1');
    pending = 3;
    expect(await m.registry.metrics()).toContain('relay_approvals_pending 3');
  });

  it('REQ-209: a scrape with the database down still answers, with the pending count unknown', async () => {
    const warnings: string[] = [];
    const m = createApiMetrics({
      pool: () => ({ total: 2, idle: 1, waiting: 0 }),
      approvalsPending: () => Promise.reject(new Error('connection refused')),
      log: { warn: (_obj, msg) => warnings.push(msg) },
    });
    const text = await m.registry.metrics();
    expect(text).toContain('# TYPE relay_approvals_pending gauge');
    // prom-client writes `Nan`; the Prometheus parser reads any case of NaN.
    expect(text).toMatch(/^relay_approvals_pending nan$/im);
    expect(warnings).toEqual(['pending approvals unavailable for metrics']);
  });

  it('REQ-209: the api names its own cancels and leaves relay_runs_ended_total to the worker', async () => {
    const m = metrics();
    m.runCancelled('reject');
    const text = await m.registry.metrics();
    expect(text).toContain('relay_runs_cancelled_by_api_total{via="reject"} 1');
    expect(text).toContain('relay_runs_cancelled_by_api_total{via="cancel"} 0');
    expect(text).not.toContain('relay_runs_ended_total');
  });
});
