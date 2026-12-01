import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, type RouteRegistrar } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import type { NewAuditEvent, NewRun, RunState, TriggerTarget } from '@relay/db';
import { auditSourceFor } from '../../../src/routes/audit-source.js';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  endRequestSpan,
  startRequestSpan,
  detached,
  startTracing,
  traceDbQuery,
  type Tracing,
} from '../../../src/observability/tracing.js';
import {
  createTriggerService,
  type TriggerRepositories,
} from '../../../src/services/trigger-service.js';
import { spanCollector } from '../../support/span-collector.js';

const TOKEN = 't'.repeat(43);
const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
});
const collected = spanCollector();
let tracing: Tracing;

beforeAll(() => {
  tracing = startTracing({
    enabled: true,
    endpoint: 'http://localhost:4318',
    serviceName: 'relay-api-test',
    spanProcessor: collected.processor,
  });
});
afterAll(async () => {
  await tracing.shutdown();
});

const definition = {
  id: 'wf_demo',
  name: 'Demo',
  trigger: { type: 'manual' as const },
  entry: 'n',
  limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes: [{ id: 'n', type: 'notify', params: {}, next: null }],
};
const workflow: TriggerTarget = {
  id: 'wf_demo',
  status: 'published',
  version: 1,
  definition,
};

/** The real trigger service over in-memory repositories, behind the real hooks. */
function triggerApp(created: NewRun[], audited: NewAuditEvent[] = []) {
  const repos: TriggerRepositories = {
    workflows: { getTriggerTarget: () => Promise.resolve(workflow) },
    runs: {
      createQueued: (run) => {
        created.push(run);
        const state: RunState = {
          id: run.runId,
          workflowId: 'wf_demo',
          status: 'queued',
          snapshot: definition,
          triggerType: 'manual',
          input: {},
          currentNodeId: 'n',
          stepsExecuted: 0,
          aiTokensUsed: 0,
          error: null,
          cancelRequestedAt: null,
          reclaimCount: 0,
          traceId: run.traceId,
          traceParent: run.traceParent,
          createdAt: new Date(0),
          startedAt: null,
          finishedAt: null,
          workspaceId: 'ws_default',
          secretPins: {},
        };
        return Promise.resolve({ kind: 'created' as const, run: state });
      },
    },
    jobs: { enqueue: () => Promise.resolve() },
    audit: {
      append: (event) => {
        audited.push(event);
        return Promise.resolve();
      },
    },
  };
  const triggers = createTriggerService({
    uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
  });
  const routes: RouteRegistrar = (a) => {
    a.post('/workflows/:id/trigger', async (req) => {
      const res = await triggers.manual('wf_demo', {}, req.log, auditSourceFor(req));
      return { ok: res.ok };
    });
  };
  return buildApi(config, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [routes],
    publicRoutes: [],
  });
}

describe('api tracing', () => {
  it('REQ-061: the trigger service stores the run.trigger trace, nested under the request span', async () => {
    const created: NewRun[] = [];
    const audited: NewAuditEvent[] = [];
    const app = triggerApp(created, audited);
    const res = await app.inject({
      method: 'POST',
      url: '/workflows/wf_demo/trigger',
      headers: { authorization: `Bearer ${TOKEN}`, 'x-request-id': 'req-trace-1' },
    });
    await app.close();
    expect(res.statusCode).toBe(200);

    const trigger = collected.spans.find(
      (s) => s.name === 'run.trigger' && s.spanContext().traceId === created[0]?.traceId,
    );
    const request = collected.spans.find(
      (s) => s.spanContext().spanId === trigger?.parentSpanContext?.spanId,
    );
    expect(request?.name).toBe('POST /workflows/:id/trigger');
    expect(request?.attributes['http.response.status_code']).toBe(200);
    expect(trigger?.ended).toBe(true);
    expect(created[0]?.traceParent).toBe(
      `00-${trigger?.spanContext().traceId ?? ''}-${trigger?.spanContext().spanId ?? ''}-01`,
    );
    // The audit row carries the request's trace and id, so a reviewer can jump to it (REQ-215).
    expect(audited).toMatchObject([
      { actorType: 'demo_token', requestId: 'req-trace-1', traceId: created[0]?.traceId },
    ]);
    // The raw path never becomes a span name or attribute.
    expect(JSON.stringify(collected.spans.map((s) => [s.name, s.attributes]))).not.toContain(
      'wf_demo/trigger',
    );
  });

  it('REQ-061: a caller traceparent, even a not-sampled one, is a link and never sets the run trace', async () => {
    const created: NewRun[] = [];
    const app = triggerApp(created);
    const callerTrace = 'c'.repeat(32);
    const res = await app.inject({
      method: 'POST',
      url: '/workflows/wf_demo/trigger',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        traceparent: `00-${callerTrace}-${'d'.repeat(16)}-00`,
      },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(created[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(created[0]?.traceId).not.toBe(callerTrace);
    // Still sampled and stored, so the worker's claims link back to it.
    expect(created[0]?.traceParent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const request = collected.spans.find(
      (s) =>
        s.name === 'POST /workflows/:id/trigger' && s.spanContext().traceId === created[0]?.traceId,
    );
    expect(request?.parentSpanContext).toBeUndefined();
    expect(request?.links.map((l) => l.context.traceId)).toEqual([callerTrace]);
  });
});

describe('api database spans (REQ-274)', () => {
  it('REQ-274: a statement in a request is a client span under the request span, with no SQL text', async () => {
    const req = startRequestSpan({}, 'GET', '/runs/:runId');
    await context.with(req.context, () =>
      traceDbQuery({ operation: 'SELECT', table: 'runs' }, () => Promise.resolve([])),
    );
    endRequestSpan(req.span, 200);
    const db = collected.spans.find((s) => s.name === 'SELECT runs');
    expect(db?.parentSpanContext?.spanId).toBe(req.span.spanContext().spanId);
    expect(db?.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'SELECT',
      'db.collection.name': 'runs',
    });
  });

  it('REQ-274: a background statement with no active span opens none; a failure keeps the SQLSTATE only', async () => {
    const before = collected.spans.length;
    await traceDbQuery({ operation: 'DELETE', table: 'runs' }, () => Promise.resolve(0));
    expect(collected.spans.length).toBe(before);

    const req = startRequestSpan({}, 'POST', '/hooks/:workflowId');
    const pgError = Object.assign(new Error('value maya@example.com violates check'), {
      code: '23514',
    });
    await expect(
      context.with(req.context, () =>
        traceDbQuery({ operation: 'INSERT', table: 'runs' }, () => Promise.reject(pgError)),
      ),
    ).rejects.toBe(pgError);
    endRequestSpan(req.span, 500);
    const db = collected.spans.find((s) => s.name === 'INSERT runs');
    expect(db?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(db?.attributes['error.type']).toBe('23514');
    expect(JSON.stringify([db?.attributes, db?.events])).not.toContain('example.com');
  });

  it('REQ-274: a timer that outlives its request opens no span under the ended request, and a detached one runs outside it', async () => {
    const req = startRequestSpan({}, 'GET', '/events');
    endRequestSpan(req.span, 200);
    const before = collected.spans.length;
    await context.with(req.context, () =>
      traceDbQuery({ operation: 'SELECT', table: 'run_events' }, () => Promise.resolve([])),
    );
    expect(collected.spans.length).toBe(before);

    const live = startRequestSpan({}, 'GET', '/events');
    let inside: unknown = 'unset';
    context.with(live.context, () => {
      detached(() => {
        inside = trace.getActiveSpan();
      })();
    });
    endRequestSpan(live.span, 200);
    expect(inside).toBeUndefined();
  });
});
