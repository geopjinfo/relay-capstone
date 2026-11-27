import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, type RouteRegistrar } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { startRunTrace, startTracing, type Tracing } from '../../../src/observability/tracing.js';
import { spanCollector } from '../../support/span-collector.js';

const TOKEN = 't'.repeat(43);
const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
});
const collected = spanCollector();
let tracing: Tracing;

beforeAll(async () => {
  tracing = await startTracing({
    enabled: true,
    endpoint: 'http://localhost:4318',
    serviceName: 'relay-api-test',
    spanProcessor: collected.processor,
  });
});
afterAll(async () => {
  await tracing.shutdown();
});

describe('api tracing', () => {
  it('REQ-061: run.trigger nests under the request span and its traceparent is stored', async () => {
    let stored: { traceId: string; traceParent: string | null } | undefined;
    const routes: RouteRegistrar = (a) => {
      a.post('/workflows/:id/trigger', () => {
        const run = startRunTrace('wf_demo');
        stored = { traceId: run.traceId, traceParent: run.traceParent };
        run.end();
        return { ok: true };
      });
    };
    const app = buildApi(config, {
      logger: pino({ level: 'silent' }),
      platformRoutes: [routes],
      publicRoutes: [],
    });
    const res = await app.inject({
      method: 'POST',
      url: '/workflows/wf_demo/trigger',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    await app.close();
    expect(res.statusCode).toBe(200);

    const request = collected.spans.find((s) => s.name === 'POST /workflows/:id/trigger');
    const trigger = collected.spans.find((s) => s.name === 'run.trigger');
    expect(request?.attributes['http.response.status_code']).toBe(200);
    expect(trigger?.parentSpanContext?.spanId).toBe(request?.spanContext().spanId);
    expect(stored?.traceId).toBe(trigger?.spanContext().traceId);
    expect(stored?.traceParent).toBe(
      `00-${trigger?.spanContext().traceId ?? ''}-${trigger?.spanContext().spanId ?? ''}-01`,
    );
    // The raw path never becomes a span name or attribute.
    expect(JSON.stringify(collected.spans.map((s) => [s.name, s.attributes]))).not.toContain(
      'wf_demo/trigger',
    );
  });
});
