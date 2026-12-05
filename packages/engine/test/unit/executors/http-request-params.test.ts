import { describe, expect, it } from 'vitest';
import { httpRequestExecutor } from '../../../src/executors/http-request.js';
import {
  atPointer,
  httpRequestParamProblems,
  withHttpRequestParams,
  withQuery,
} from '../../../src/executors/http-request-params.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import type { WorkflowDefinition } from '../../../src/definition/definition.js';
import { lintDefinition } from '../../../src/validate/lint-definition.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { catalog, plannedNode } from '../../support/plan.js';

const ctx = { attempt: 1, signal: new AbortController().signal };
const URL_BASE = 'https://api.example.test/items';

function def(
  params: Record<string, unknown>,
  more: WorkflowDefinition['nodes'] = [],
): WorkflowDefinition {
  return {
    id: 'wf_p',
    name: 'p',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'call',
        type: 'http_request',
        params: { method: 'GET', url: URL_BASE, ...params },
        next: more[0]?.id ?? null,
      },
      ...more,
    ],
  };
}

const errors = (d: WorkflowDefinition, on = true) => {
  const r = validateDefinition(d, catalog, on ? { httpRequestParams: true } : {});
  return r.ok ? [] : r.errors.map((e) => [e.code, e.path]);
};

describe('http_request params (REQ-465 part two)', () => {
  it('REQ-465: without the option the new params are unknown, so graded publish is unchanged', () => {
    expect(errors(def({ query: { a: '1' }, timeout_ms: 500 }), false)).toEqual([
      ['unknown_param', 'nodes.0.params.query'],
      ['unknown_param', 'nodes.0.params.timeout_ms'],
    ]);
  });

  it('REQ-465: with it, query, response, timeout_ms and max_response_bytes publish', () => {
    expect(
      errors(
        def({
          query: { q: '{{trigger.body.q}}', page: 2, all: true },
          response: { id: '/data/id', whole: '', slash: '/a~1b' },
          timeout_ms: 2_500,
          max_response_bytes: 4_096,
        }),
      ),
    ).toEqual([]);
  });

  it('REQ-465: publish refuses bad values in each new param', () => {
    expect(
      errors(
        def({
          query: { '': 'x', nested: { a: 1 } },
          response: { Bad: '/a', ok: 'no-slash', tilde: '/a~2' },
          timeout_ms: 50,
          max_response_bytes: 0,
        }),
      ),
    ).toEqual([
      ['invalid_param_type', 'nodes.0.params.query'],
      ['invalid_param_type', 'nodes.0.params.query.nested'],
      ['invalid_param_type', 'nodes.0.params.response.Bad'],
      ['invalid_param_type', 'nodes.0.params.response.ok'],
      ['invalid_param_type', 'nodes.0.params.response.tilde'],
      ['invalid_param_type', 'nodes.0.params.timeout_ms'],
      ['invalid_param_type', 'nodes.0.params.max_response_bytes'],
    ]);
    expect(httpRequestParamProblems({ response: {} })).toEqual([
      { path: 'response', message: 'response maps 1 to 50 fields' },
    ]);
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${String(i)}`, 'v']));
    expect(httpRequestParamProblems({ query: many })[0]?.path).toBe('query');
    expect(
      httpRequestParamProblems({ timeout_ms: 1.5, max_response_bytes: 10 * 1024 * 1024 + 1 }),
    ).toHaveLength(2);
  });

  it('REQ-465: a query template must name something that exists, as any template must', () => {
    expect(errors(def({ query: { q: '{{nodes.ghost.output.x}}' } }))).toContainEqual([
      'dangling_reference',
      'nodes.0.params.query',
    ]);
  });

  it('REQ-465: only http_request gets the params', () => {
    const notify = catalog.node('notify');
    expect(withHttpRequestParams(notify)).toBe(notify);
    expect(withHttpRequestParams(catalog.node('http_request')).templatableParams).toContain(
      'query',
    );
  });

  it('REQ-465: query values are templated, then appended and encoded after any query the url has', async () => {
    const step = plannedNode(
      {
        type: 'http_request',
        params: {
          method: 'GET',
          url: `${URL_BASE}?fixed=1`,
          query: { q: '{{trigger.body.q}}', n: 2, on: false },
        },
      },
      { q: 'a&b=c d' },
    );
    expect(step.input['query']).toEqual({ q: 'a&b=c d', n: 2, on: false });
    const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    await httpRequestExecutor({ client }).execute(step, ctx);
    expect(client.requests[0]?.url).toBe(`${URL_BASE}?fixed=1&q=a%26b%3Dc+d&n=2&on=false`);
    expect(withQuery(URL_BASE, null)).toBe(URL_BASE);
    // The url as written is kept byte for byte: a presigned query or odd path must not change.
    const signed = 'https://h.test/a/%2e%2e/b?sig=a%2Bb%20c&flag&x=~*;y';
    expect(withQuery(signed, { q: 1 })).toBe(`${signed}&q=1`);
    expect(withQuery('https://h.test/p?', { q: 1 })).toBe('https://h.test/p?q=1');
    expect(withQuery('https://h.test/p#frag', { q: 'x y' })).toBe('https://h.test/p?q=x+y#frag');
    expect(withQuery('https://h.test/p', {})).toBe('https://h.test/p');
    expect(withQuery(URL_BASE, { x: { nested: true } })).toBe(URL_BASE);
  });

  it('REQ-465: timeout_ms and max_response_bytes go to the client with the request', async () => {
    const step = plannedNode({
      type: 'http_request',
      params: { method: 'GET', url: URL_BASE, timeout_ms: 750, max_response_bytes: 2_048 },
    });
    const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    await httpRequestExecutor({ client }).execute(step, ctx);
    expect(client.requests[0]).toMatchObject({ timeoutMs: 750, maxResponseBytes: 2_048 });
    const plain = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    await httpRequestExecutor({ client: plain }).execute(
      plannedNode({ type: 'http_request', params: { method: 'GET', url: URL_BASE } }),
      ctx,
    );
    expect(plain.requests[0]).not.toHaveProperty('timeoutMs');
    expect(plain.requests[0]).not.toHaveProperty('maxResponseBytes');
    // A snapshot publish never checked can't hand the client a cap it would throw on.
    const odd = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    const result = await httpRequestExecutor({ client: odd }).execute(
      plannedNode({
        type: 'http_request',
        params: { method: 'GET', url: URL_BASE, timeout_ms: 0, max_response_bytes: 1.5 },
      }),
      ctx,
    );
    expect(result.kind).toBe('succeeded');
    expect(odd.requests[0]).not.toHaveProperty('timeoutMs');
    expect(odd.requests[0]).not.toHaveProperty('maxResponseBytes');
  });

  it('REQ-465: response maps body values into output.fields, null where nothing is found', async () => {
    const step = plannedNode({
      type: 'http_request',
      params: {
        method: 'GET',
        url: URL_BASE,
        response: {
          id: '/data/id',
          second: '/data/tags/1',
          slash: '/a~1b',
          gone: '/data/nope',
          root: '',
          odd: 7,
        },
      },
    });
    const body = { data: { id: 'cus_1', tags: ['x', 'y'] }, 'a/b': 3 };
    const client = new FakeSideEffectClient().answer({ status: 200, body, replayed: false });
    const result = await httpRequestExecutor({ client }).execute(step, ctx);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: {
        status: 200,
        body,
        fields: { id: 'cus_1', second: 'y', slash: 3, gone: null, root: body, odd: null },
      },
    });
    const plain = new FakeSideEffectClient().answer({ status: 200, body, replayed: false });
    const unmapped = await httpRequestExecutor({ client: plain }).execute(
      plannedNode({ type: 'http_request', params: { method: 'GET', url: URL_BASE } }),
      ctx,
    );
    expect(unmapped).toMatchObject({ output: { status: 200, body } });
    expect(unmapped.kind === 'succeeded' ? unmapped.output : null).not.toHaveProperty('fields');
    const listed = new FakeSideEffectClient().answer({ status: 200, body, replayed: false });
    const asList = await httpRequestExecutor({ client: listed }).execute(
      plannedNode({
        type: 'http_request',
        params: { method: 'GET', url: URL_BASE, response: ['/data/id'] },
      }),
      ctx,
    );
    expect(asList.kind === 'succeeded' ? asList.output : null).not.toHaveProperty('fields');
  });

  it('REQ-465: a JSON Pointer follows RFC 6901', () => {
    const doc = { a: [{ 'b~c': 1 }], '': 'empty', n: null };
    expect(atPointer(doc, '/a/0/b~0c')).toBe(1);
    expect(atPointer(doc, '/a/01')).toBeUndefined();
    expect(atPointer(doc, '/a/-')).toBeUndefined();
    expect(atPointer(doc, '/')).toBe('empty');
    expect(atPointer(doc, '/n')).toBeNull();
    expect(atPointer(doc, '/n/x')).toBeUndefined();
    expect(atPointer('text', '/x')).toBeUndefined();
    expect(atPointer({ o: {} }, '/o/toString')).toBeUndefined();
  });

  it('REQ-465: a run whose snapshot uses the params needs a worker that reads them', () => {
    expect(requiredFeatures({ snapshot: def({ timeout_ms: 500 }) })).toContain(
      'http_request_params',
    );
    expect(requiredFeatures({ snapshot: def({}) })).not.toContain('http_request_params');
    const notify = def({}, [
      {
        id: 'n',
        type: 'notify',
        params: { channel: 'chat', to: '#s', message: 'm', query: 1 },
        next: null,
      },
    ]);
    expect(requiredFeatures({ snapshot: notify })).not.toContain('http_request_params');
  });

  it('REQ-465: lint reads query templates and knows a mapped step outputs fields', () => {
    const outputFields = new Map([['http_request', ['status', 'body']]]);
    const reader = def({ response: { id: '/id' } }, [
      {
        id: 'next',
        type: 'http_request',
        params: {
          method: 'GET',
          url: URL_BASE,
          query: { id: '{{nodes.call.output.fields.id}}', x: '{{nodes.call.output.nope}}' },
        },
        next: null,
      },
    ]);
    const findings = lintDefinition(reader, { catalog, outputFields }).map((f) => [
      f.code,
      f.message,
    ]);
    expect(findings.filter(([code]) => code === 'template_unknown_field')).toHaveLength(1);
    expect(findings.some(([, m]) => m?.includes('nope'))).toBe(true);
  });
});
