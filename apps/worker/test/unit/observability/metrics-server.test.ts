import { pino } from 'pino';
import { Gauge, Registry } from 'prom-client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  startMetricsServer,
  type MetricsServer,
} from '../../../src/observability/metrics-server.js';

const log = pino({ level: 'silent' });
let server: MetricsServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function start(registry: Registry): Promise<string> {
  server = await startMetricsServer(registry, { host: '127.0.0.1', port: 0 }, log);
  return `http://127.0.0.1:${String(server.port)}`;
}

describe('worker metrics listener', () => {
  it('REQ-046: answers /health with 200 even when a metric collector fails', async () => {
    const registry = new Registry();
    // Stands in for the queue-depth gauge when Postgres is down: liveness must not depend on it.
    new Gauge({
      name: 'broken',
      help: 'always fails',
      registers: [registry],
      collect() {
        throw new Error('db down');
      },
    });
    const base = await start(registry);
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok\n');
    expect((await fetch(`${base}/metrics`)).status).toBe(500);
  });

  it('REQ-046: still serves /metrics and 404s anything else', async () => {
    const base = await start(new Registry());
    expect((await fetch(`${base}/metrics`)).status).toBe(200);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/health`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/health`, { method: 'HEAD' })).status).toBe(200);
  });
});
