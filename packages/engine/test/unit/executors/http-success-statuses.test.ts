import { describe, expect, it } from 'vitest';
import { httpRequestExecutor } from '../../../src/executors/http-request.js';
import {
  httpRequestParamProblems,
  parseSuccessStatuses,
} from '../../../src/executors/http-request-params.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import type { WorkflowDefinition } from '../../../src/definition/definition.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { catalog, plannedNode } from '../../support/plan.js';

const ctx = { attempt: 1, signal: new AbortController().signal };
const URL_BASE = 'https://api.example.test/items';

function def(params: Record<string, unknown>): WorkflowDefinition {
  return {
    id: 'wf_s',
    name: 's',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'call',
        type: 'http_request',
        params: { method: 'POST', url: URL_BASE, ...params },
        next: null,
      },
    ],
  };
}

const errors = (d: WorkflowDefinition, on = true) => {
  const r = validateDefinition(d, catalog, on ? { httpRequestParams: true } : {});
  return r.ok ? [] : r.errors.map((e) => [e.code, e.path]);
};

const step = (success_statuses: unknown) =>
  plannedNode({
    type: 'http_request',
    params: { method: 'POST', url: URL_BASE, body: { a: 1 }, success_statuses },
  });

describe('http_request success_statuses (REQ-572)', () => {
  it('REQ-572: without connections on, success_statuses is an unknown param, so graded is unchanged', () => {
    expect(errors(def({ success_statuses: '2xx,404' }), false)).toEqual([
      ['unknown_param', 'nodes.0.params.success_statuses'],
    ]);
  });

  it('REQ-572: publish accepts statuses and classes, and refuses anything else', () => {
    expect(errors(def({ success_statuses: '2xx, 404,409' }))).toEqual([]);
    for (const bad of ['', '2xx,', '199', '600', '1xx', '4XX', '40', 'ok', '404;409'])
      expect(errors(def({ success_statuses: bad })), bad).toEqual([
        ['invalid_param_type', 'nodes.0.params.success_statuses'],
      ]);
    expect(errors(def({ success_statuses: [404] }))).toEqual([
      ['invalid_param_type', 'nodes.0.params.success_statuses'],
    ]);
    const many = Array.from({ length: 51 }, (_, i) => String(200 + i)).join(',');
    expect(httpRequestParamProblems({ success_statuses: many })).toHaveLength(1);
    expect(
      httpRequestParamProblems({ success_statuses: many.split(',').slice(1).join(',') }),
    ).toEqual([]);
  });

  it('REQ-572: a list expands its classes and keeps each status once, in order', () => {
    expect(parseSuccessStatuses('409,404,404')).toEqual([404, 409]);
    const two = parseSuccessStatuses('2xx,204');
    expect(two).toHaveLength(100);
    expect(two?.[0]).toBe(200);
    expect(two?.at(-1)).toBe(299);
  });

  it('REQ-572: a listed status answers the step, with the status in the output for a condition to read', async () => {
    const client = new FakeSideEffectClient().answer({
      status: 404,
      body: { error: 'no such customer' },
      replayed: false,
    });
    const result = await httpRequestExecutor({ client }).execute(step('2xx,404'), ctx);
    expect(client.requests[0]?.successStatuses).toContain(404);
    expect(client.requests[0]?.successStatuses).toContain(200);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { status: 404, body: { error: 'no such customer' } },
      attempts: [{ kind: 'http_call', status: 404 }],
    });
  });

  it('REQ-572: a status not listed still fails the step with its class, as in v1', async () => {
    const client = new FakeSideEffectClient().answer(
      new UpstreamError('upstream_http', 'transient', 'upstream answered 503', { status: 503 }),
    );
    const result = await httpRequestExecutor({ client }).execute(step('2xx,404'), ctx);
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_http' },
    });
  });

  it('REQ-572: without the param, or with a list publish never checked, the client keeps the 2xx rule', async () => {
    for (const value of [undefined, 'nope', 404]) {
      const client = new FakeSideEffectClient();
      await httpRequestExecutor({ client }).execute(step(value), ctx);
      expect(client.requests[0], String(value)).not.toHaveProperty('successStatuses');
    }
  });

  it('REQ-572: a run whose snapshot sets success_statuses needs a worker that reads it', () => {
    expect(requiredFeatures({ snapshot: def({ success_statuses: '2xx,404' }) })).toContain(
      'http_request_params',
    );
  });
});
