import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { DatabaseFailureError } from '../../../src/lease.js';
import { parseDefinition } from '../../../src/definition/definition.js';
import {
  callOperationExecutor,
  CheckCache,
  operationOrigin,
} from '../../../src/executors/call-operation.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import type {
  OperationRef,
  OperationSource,
  PinnedOperation,
} from '../../../src/ports/operation-source.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { readPackJson } from '../../support/pack-data.js';
import { definitionConnectionNames } from '../../../src/secrets/connection-ref.js';
import {
  operationKey,
  validateDefinition,
  type PublishOperation,
} from '../../../src/validate/validate-definition.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal, workspaceId: 'ws_1' };

const charge: PinnedOperation = {
  method: 'POST',
  path: '/customers/{customer}/charges',
  servers: ['{scheme}://api.example.test', '/relative', 'https://api.example.test/v1/'],
  paramsCheck: {
    type: 'object',
    properties: {
      path: {
        type: 'object',
        properties: { customer: { type: 'string', minLength: 1 } },
        required: ['customer'],
        additionalProperties: false,
      },
      query: {
        type: 'object',
        properties: { expand: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false,
      },
      header: {
        type: 'object',
        properties: { 'x-request-tag': { type: 'string' } },
        additionalProperties: false,
      },
      body: {
        type: 'object',
        properties: { amount: { type: 'integer', minimum: 1 } },
        required: ['amount'],
        additionalProperties: false,
      },
    },
    required: ['path', 'body'],
    additionalProperties: false,
  },
  outputCheck: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  },
};

const lookup: PinnedOperation = {
  method: 'GET',
  path: '/files/{name}',
  servers: ['https://files.example.test'],
  paramsCheck: {
    type: 'object',
    properties: {
      path: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
      query: {
        type: 'object',
        properties: {
          tag: { type: 'array', items: { type: 'string' } },
          page: { type: 'integer' },
        },
        additionalProperties: false,
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  outputCheck: {},
};

class FakeOperations implements OperationSource {
  readonly reads: OperationRef[] = [];
  constructor(private readonly ops: Readonly<Record<string, PinnedOperation>>) {}
  get(ref: OperationRef): Promise<PinnedOperation | null> {
    this.reads.push(ref);
    return Promise.resolve(
      this.ops[`${ref.integration}@${String(ref.version)}#${ref.operation}`] ?? null,
    );
  }
}

const operations = new FakeOperations({
  'payments@2#create_charge': charge,
  'files@1#get_file': lookup,
  'files@1#trace_it': { ...lookup, method: 'TRACE' },
  // A spec that documents a body on a GET: the check passes it, the executor still won't send it.
  'files@1#search': { ...lookup, paramsCheck: { type: 'object' } },
  'files@1#nowhere': { ...lookup, servers: ['/v1', 'https://{region}.example.test'] },
});

function planned(params: Record<string, unknown>, body: unknown = {}): PlannedStep {
  const parsed = parseDefinition({
    id: 'wf_call',
    name: 'Call',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [{ id: 'call', type: 'call_operation', params, next: null }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const outcome = planNextStep({
    runId: 'run_1',
    definition: parsed.definition,
    catalog: pack,
    extension,
    stepsExecuted: 0,
    currentNodeId: 'call',
    openStep: null,
    scope: { trigger: { body }, nodes: {} },
    stepCeiling: 1000,
    latestGate: null,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

const chargeParams = {
  integration: 'payments',
  version: 2,
  operation: 'create_charge',
  method: 'POST',
  path: { customer: '{{trigger.body.customer}}' },
  query: { expand: ['customer', 'invoice'] },
  header: { 'X-Request-Tag': 'relay' },
  body: { amount: '{{trigger.body.amount}}' },
};

describe('call_operation (REQ-494 part three)', () => {
  it('REQ-494: a POST fills the path, explodes list query values, sends the step key and returns status and body', async () => {
    const client = new FakeSideEffectClient().answer({
      status: 201,
      body: { id: 'ch_1' },
      replayed: false,
    });
    const step = planned(chargeParams, { customer: 'cus 1/2', amount: 500 });
    expect(step.isSideEffect).toBe(true);
    const result = await callOperationExecutor({ client, operations }).execute(step, ctx);
    expect(result).toEqual({
      kind: 'succeeded',
      output: { status: 201, body: { id: 'ch_1' } },
      next: null,
      attempts: [{ kind: 'http_call', status: 201, replayed: false }],
    });
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: 'https://api.example.test/v1/customers/cus%201%2F2/charges?expand=customer&expand=invoice',
        headers: { 'x-request-tag': 'relay' },
        body: { amount: 500 },
        idempotencyKey: 'run_1:1',
      },
    ]);
    expect(operations.reads.at(-1)).toEqual({
      workspaceId: 'ws_1',
      integration: 'payments',
      version: 2,
      operation: 'create_charge',
    });
  });

  it('REQ-494: a GET is a read with no step key, and the path value is encoded into its segment', async () => {
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: 'plain',
      replayed: false,
    });
    const step = planned({
      integration: 'files',
      version: 1,
      operation: 'get_file',
      method: 'GET',
      path: { name: 'a b?#' },
      query: { tag: ['a', 'b'], page: 2 },
    });
    expect(step.isSideEffect).toBe(false);
    expect(step.idempotencyKey).toBeNull();
    const result = await callOperationExecutor({ client, operations }).execute(step, ctx);
    expect(result).toMatchObject({ kind: 'succeeded', output: { status: 200, body: 'plain' } });
    expect(client.requests).toEqual([
      {
        method: 'GET',
        url: 'https://files.example.test/files/a%20b%3F%23?tag=a&tag=b&page=2',
        headers: {},
      },
    ]);
  });

  it('REQ-494: params that fail the check, a body on a GET, a reserved or bad header and an unopened credential fail invalid_params and send nothing', async () => {
    const client = new FakeSideEffectClient();
    const run = (params: Record<string, unknown>, body: unknown = {}) =>
      callOperationExecutor({ client, operations }).execute(planned(params, body), ctx);
    const failures = [
      await run(chargeParams, { customer: 'cus_1', amount: 0 }),
      await run({ ...chargeParams, body: undefined }, { customer: 'cus_1' }),
      await run({ ...chargeParams, header: { 'x-other': 'no' } }, { customer: 'c', amount: 1 }),
      await run({ ...chargeParams, auth: { 'Content-Length': 'x' } }, { customer: 'c', amount: 1 }),
      await run({ ...chargeParams, auth: { 'bad header': 'x' } }, { customer: 'c', amount: 1 }),
      await run(
        { ...chargeParams, auth: { authorization: { $connection: 'stripe' } } },
        { customer: 'c', amount: 1 },
      ),
      await run({
        integration: 'files',
        version: 1,
        operation: 'get_file',
        method: 'GET',
        path: { name: '..' },
      }),
    ];
    expect(failures.map((f) => (f.kind === 'failed' ? [f.error.code, f.class] : f.kind))).toEqual(
      Array.from({ length: failures.length }, () => ['invalid_params', 'permanent']),
    );
    const messages = failures.map((f) => (f.kind === 'failed' ? f.error.message : ''));
    expect(messages[0]).toBe('payments v2 create_charge: /body/amount must be >= 1');
    expect(messages[3]).toBe("payments v2 create_charge: auth can't set the Content-Length header");
    expect(messages[5]).toBe(
      'payments v2 create_charge: auth header authorization has no credential',
    );
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: values the check or the executor refuse fail invalid_params before sending: GET body, empty or dot path values, typed values and a credential named twice', async () => {
    const client = new FakeSideEffectClient();
    const exec = callOperationExecutor({ client, operations });
    const file = { integration: 'files', version: 1, operation: 'get_file', method: 'GET' };
    const results = [
      await exec.execute(
        planned({ ...file, operation: 'search', path: { name: 'a' }, body: { x: 1 } }),
        ctx,
      ),
      await exec.execute(planned({ ...file, path: { name: '' } }), ctx),
      await exec.execute(planned({ ...file, path: { name: '.' } }), ctx),
      await exec.execute(planned({ ...file, path: { name: 'a' }, query: { page: { n: 1 } } }), ctx),
      await exec.execute(
        planned(
          { ...chargeParams, header: { 'x-request-tag': ['a'] } },
          { customer: 'c', amount: 1 },
        ),
        ctx,
      ),
      await exec.execute(
        planned({ ...chargeParams, header: { Host: 'evil.test' } }, { customer: 'c', amount: 1 }),
        ctx,
      ),
    ];
    const step = planned(chargeParams, { customer: 'c', amount: 1 });
    results.push(
      await exec.execute(
        { ...step, input: { ...step.input, auth: { Authorization: 'a', authorization: 'b' } } },
        ctx,
      ),
    );
    expect(results.map((r) => (r.kind === 'failed' ? r.error.code : r.kind))).toEqual(
      Array.from({ length: results.length }, () => 'invalid_params'),
    );
    expect(results.map((r) => (r.kind === 'failed' ? r.error.message : ''))).toEqual([
      'files v1 search: a GET request sends no body',
      'files v1 get_file: path parameter name needs a string, number or boolean other than empty, . or ..',
      'files v1 get_file: path parameter name needs a string, number or boolean other than empty, . or ..',
      expect.stringContaining('files v1 get_file: /query/page'),
      expect.stringContaining('payments v2 create_charge: /header/x-request-tag'),
      expect.stringContaining('payments v2 create_charge: /header'),
      'payments v2 create_charge: auth names authorization twice',
    ]);
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: past a loose check the executor itself refuses a body on HEAD, non-scalar path, query and header values, and a header Relay sets', async () => {
    const loose = new FakeOperations({
      'files@1#search': { ...lookup, paramsCheck: { type: 'object' } },
      'files@1#peek': { ...lookup, method: 'HEAD', paramsCheck: { type: 'object' } },
    });
    const client = new FakeSideEffectClient();
    const exec = callOperationExecutor({ client, operations: loose });
    const search = { integration: 'files', version: 1, operation: 'search', method: 'GET' };
    const messages = [];
    for (const params of [
      { ...search, operation: 'peek', method: 'HEAD', path: { name: 'a' }, body: { x: 1 } },
      { ...search, path: { name: ['a'] } },
      { ...search, path: { name: 'a' }, query: { page: { n: 1 } } },
      { ...search, path: { name: 'a' }, header: { 'x-tag': { n: 1 } } },
      { ...search, path: { name: 'a' }, header: { Host: 'evil.test' } },
    ]) {
      const r = await exec.execute(planned(params), ctx);
      messages.push(r.kind === 'failed' ? `${r.error.code}: ${r.error.message}` : r.kind);
    }
    expect(messages).toEqual([
      'invalid_params: files v1 peek: a HEAD request sends no body',
      'invalid_params: files v1 search: path parameter name needs a string, number or boolean other than empty, . or ..',
      'invalid_params: files v1 search: query parameter page must be a string, number, boolean or a list of them',
      'invalid_params: files v1 search: header x-tag must be a string, number or boolean',
      "invalid_params: files v1 search: header can't set the host header",
    ]);
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: a server with a query or fragment is skipped, and an empty 2xx text body is not checked', async () => {
    const tricky = new FakeOperations({
      'files@1#get_file': {
        ...lookup,
        servers: [
          'https://a.example.test/v1?key=1',
          'https://b.example.test/#x',
          'https://c.example.test/api/',
        ],
        outputCheck: { type: 'object' },
      },
    });
    const client = new FakeSideEffectClient().answer({ status: 204, body: '', replayed: false });
    const result = await callOperationExecutor({ client, operations: tricky }).execute(
      planned({
        integration: 'files',
        version: 1,
        operation: 'get_file',
        method: 'GET',
        path: { name: 'a' },
      }),
      ctx,
    );
    expect(result).toMatchObject({ kind: 'succeeded', output: { status: 204, body: '' } });
    expect(client.requests[0]?.url).toBe('https://c.example.test/api/files/a');
  });

  it('REQ-494: a database failure reading the operation is thrown, so the lease lapses and the run retries', async () => {
    const failure = new DatabaseFailureError('database failure: connection terminated');
    const broken: OperationSource = { get: () => Promise.reject(failure) };
    const client = new FakeSideEffectClient();
    await expect(
      callOperationExecutor({ client, operations: broken }).execute(
        planned(chargeParams, { customer: 'c', amount: 1 }),
        ctx,
      ),
    ).rejects.toBe(failure);
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: a header named twice in different case and a stored check that does not compile fail before sending', async () => {
    const loose = new FakeOperations({
      'files@1#search': { ...lookup, paramsCheck: { type: 'object' } },
      'files@1#broken': { ...lookup, paramsCheck: { type: 'no-such-type' } },
    });
    const client = new FakeSideEffectClient();
    const exec = callOperationExecutor({ client, operations: loose });
    const search = { integration: 'files', version: 1, operation: 'search', method: 'GET' };
    const messages = [];
    for (const params of [
      { ...search, path: { name: 'a' }, header: { 'X-Tag': 'a', 'x-tag': 'b' } },
      { ...search, operation: 'broken', path: { name: 'a' } },
    ]) {
      const r = await exec.execute(planned(params), ctx);
      messages.push(r.kind === 'failed' ? `${r.error.code}: ${r.error.message}` : r.kind);
    }
    expect(messages).toEqual([
      'invalid_params: files v1 search: header names the same header twice',
      "operation_unavailable: files v1 broken: its stored checks can't be compiled",
    ]);
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: a stored operation the reader refuses fails permanent without a send', async () => {
    const broken: OperationSource = {
      get: () => Promise.reject(new Error('stored params_check is not an object')),
    };
    const client = new FakeSideEffectClient();
    const result = await callOperationExecutor({ client, operations: broken }).execute(
      planned(chargeParams, { customer: 'c', amount: 1 }),
      ctx,
    );
    expect(result).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'operation_unavailable',
        message:
          'payments v2 create_charge could not be read: stored params_check is not an object',
      },
    });
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: an opened credential goes out as its header after the spec headers', async () => {
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: { id: 'ch_2' },
      replayed: false,
    });
    const step = planned(
      { ...chargeParams, auth: { authorization: { $connection: 'stripe' } } },
      { customer: 'c', amount: 1 },
    );
    // The worker opens the connection before the executor runs.
    const opened = { ...step, input: { ...step.input, auth: { Authorization: 'Bearer sk_test' } } };
    await callOperationExecutor({ client, operations }).execute(opened, ctx);
    expect(client.requests[0]?.headers).toEqual({
      'x-request-tag': 'relay',
      authorization: 'Bearer sk_test',
    });
  });

  it('REQ-494: a missing operation, a method that differs from the pin, TRACE and a run with no workspace fail operation_unavailable', async () => {
    const client = new FakeSideEffectClient();
    const exec = callOperationExecutor({ client, operations });
    const results = [
      await exec.execute(
        planned({ ...chargeParams, version: 3 }, { customer: 'c', amount: 1 }),
        ctx,
      ),
      await exec.execute(
        planned({ ...chargeParams, method: 'PUT' }, { customer: 'c', amount: 1 }),
        ctx,
      ),
      await exec.execute(
        planned({
          integration: 'files',
          version: 1,
          operation: 'trace_it',
          method: 'GET',
          path: { name: 'a' },
        }),
        ctx,
      ),
      await exec.execute(planned(chargeParams, { customer: 'c', amount: 1 }), {
        attempt: 1,
        signal: ctx.signal,
      }),
    ];
    expect(results.map((r) => (r.kind === 'failed' ? r.error : r.kind))).toEqual([
      { code: 'operation_unavailable', message: 'payments v3 create_charge is not imported' },
      {
        code: 'operation_unavailable',
        message: 'payments v2 create_charge is POST, and the step pinned PUT',
      },
      {
        code: 'operation_unavailable',
        message: 'files v1 trace_it is TRACE, and the step pinned GET',
      },
      {
        code: 'operation_unavailable',
        message: 'payments v2 create_charge: the run has no workspace to read it from',
      },
    ]);
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: a spec with no absolute server fails invalid_url before sending', async () => {
    const client = new FakeSideEffectClient();
    const result = await callOperationExecutor({ client, operations }).execute(
      planned({
        integration: 'files',
        version: 1,
        operation: 'nowhere',
        method: 'GET',
        path: { name: 'a' },
      }),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'invalid_url' },
    });
    expect(client.requests).toEqual([]);
  });

  it('REQ-494: a 2xx body that fails the output check fails output_mismatch with its send recorded; no body is not checked', async () => {
    const client = new FakeSideEffectClient().answer(
      { status: 200, body: { id: 7 }, replayed: true },
      { status: 204, body: null, replayed: false },
    );
    const exec = callOperationExecutor({ client, operations });
    const step = planned(chargeParams, { customer: 'c', amount: 1 });
    expect(await exec.execute(step, ctx)).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'output_mismatch',
        message: 'payments v2 create_charge answered 200: /id must be string',
      },
      attempts: [{ kind: 'http_call', status: 200, replayed: true, errorCode: 'output_mismatch' }],
    });
    expect(await exec.execute(step, ctx)).toMatchObject({
      kind: 'succeeded',
      output: { status: 204, body: null },
    });
  });

  it('REQ-494: an upstream error keeps its own class and record, and the retry reuses the step key', async () => {
    const client = new FakeSideEffectClient().answer(
      new UpstreamError('upstream_http', 'transient', 'upstream answered 503', { status: 503 }),
    );
    const step = planned(chargeParams, { customer: 'c', amount: 1 });
    const result = await callOperationExecutor({ client, operations }).execute(step, {
      ...ctx,
      attempt: 2,
    });
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_http' },
      attempts: [{ kind: 'http_call', status: 503, errorCode: 'upstream_http' }],
    });
    expect(client.requests[0]?.idempotencyKey).toBe('run_1:1');
  });

  it('REQ-494: compiled checks are cached by content, least recently used out first', () => {
    const cache = new CheckCache(2);
    const a = cache.get({ type: 'string' });
    expect(cache.get({ type: 'string' })).toBe(a);
    cache.get({ type: 'number' });
    cache.get({ type: 'string' });
    cache.get({ type: 'boolean' });
    // number was the least recently used, so it went; string stayed.
    expect(cache.get({ type: 'string' })).toBe(a);
    expect(cache.get('not a schema')).toEqual({ ok: false });
  });

  it('REQ-494: a pinned set keeps its compiled checks after the shared cache evicts them (#538)', () => {
    const cache = new CheckCache(2);
    const pinned = cache.pin([{ type: 'string' }, { type: 'number' }]);
    const s = pinned.get({ type: 'string' });
    const n = pinned.get({ type: 'number' });
    // Another caller fills the shared cache, pushing both out.
    cache.get({ type: 'boolean' });
    cache.get({ type: 'integer' });
    expect(cache.get({ type: 'string' })).not.toBe(s);
    expect(pinned.get({ type: 'string' })).toBe(s);
    expect(pinned.get({ type: 'number' })).toBe(n);
    // A check outside the set still answers, through the cache.
    expect(pinned.get({ type: 'null' }).ok).toBe(true);
    expect(cache.pin(['not a schema']).get('not a schema')).toEqual({ ok: false });
  });

  it('REQ-494: a run with a call_operation step needs call_operation_step', () => {
    expect(
      requiredFeatures({
        snapshot: {
          trigger: { type: 'manual' },
          nodes: [{ type: 'call_operation', params: chargeParams }],
        },
      }),
    ).toEqual(['call_operation_step']);
  });
});

describe('call_operation auth from connections (REQ-494 part three B)', () => {
  const definition = (params: Record<string, unknown>) => {
    const parsed = parseDefinition({
      id: 'wf_call_auth',
      name: 'Call auth',
      trigger: { type: 'manual' },
      entry: 'call',
      limits: { max_steps: 5 },
      nodes: [{ id: 'call', type: 'call_operation', params, next: null }],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return parsed.definition;
  };
  const errors = (params: Record<string, unknown>, connections = true) => {
    const res = validateDefinition(definition(params), pack, { extension, connections });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
  };

  it('REQ-494: publish accepts connection references in auth and the run pins them', () => {
    const params = { ...chargeParams, auth: { Authorization: { $connection: 'pay_key' } } };
    expect(errors(params)).toEqual([]);
    expect(definitionConnectionNames(definition(params))).toEqual(['pay_key']);
  });

  it('REQ-494: publish refuses a literal or templated auth value, and auth without connections', () => {
    expect(errors({ ...chargeParams, auth: { Authorization: 'Bearer sk_live' } })).toContainEqual([
      'invalid_connection_ref',
      'nodes.0.params.auth.Authorization',
    ]);
    expect(
      errors({ ...chargeParams, auth: { Authorization: '{{trigger.body.token}}' } }).map(
        ([code]) => code,
      ),
    ).toContain('invalid_connection_ref');
    expect(
      errors({ ...chargeParams, auth: { Authorization: { $connection: 'pay_key' } } }, false),
    ).toContainEqual(['invalid_connection_ref', 'nodes.0.params.auth']);
  });

  it('REQ-494: publish refuses a header that names an auth header in another case, and a reference in header', () => {
    expect(
      errors({
        ...chargeParams,
        header: { authorization: 'Bearer mine' },
        auth: { Authorization: { $connection: 'pay_key' } },
      }),
    ).toContainEqual(['invalid_connection_ref', 'nodes.0.params.header.authorization']);
    expect(
      errors({ ...chargeParams, header: { 'X-Request-Tag': { $connection: 'pay_key' } } }),
    ).toContainEqual(['invalid_connection_ref', 'nodes.0.params.header.X-Request-Tag']);
  });

  it('REQ-494: the opened credential is sent, outside the params check', async () => {
    const step = planned(
      { ...chargeParams, auth: { Authorization: { $connection: 'pay_key' } } },
      { customer: 'c', amount: 3 },
    );
    const client = new FakeSideEffectClient().answer({
      status: 201,
      body: { id: 'ch_1' },
      replayed: false,
    });
    const result = await callOperationExecutor({ client, operations }).execute(
      { ...step, input: { ...step.input, auth: { Authorization: 'Bearer tok' } } },
      ctx,
    );
    expect(result.kind).toBe('succeeded');
    expect(client.requests[0]?.headers['authorization']).toBe('Bearer tok');
  });

  it('REQ-494: an hmac signing key signs the body into its auth header', async () => {
    const step = planned(
      { ...chargeParams, auth: { 'X-Signature': { $connection: 'pay_sign' } } },
      { customer: 'c', amount: 3 },
    );
    const client = new FakeSideEffectClient().answer({
      status: 201,
      body: { id: 'ch_1' },
      replayed: false,
    });
    const result = await callOperationExecutor({ client, operations }).execute(step, {
      ...ctx,
      signing: { header: 'X-Signature', algorithm: 'sha256', encoding: 'hex', key: 'k' },
    });
    expect(result.kind).toBe('succeeded');
    const sent = client.requests[0];
    expect(sent?.rawBody).toBe('{"amount":3}');
    expect(sent?.headers['x-signature']).toBe(
      createHmac('sha256', 'k').update('{"amount":3}').digest('hex'),
    );
  });

  it('REQ-494: the operation origin is the first usable server', () => {
    expect(operationOrigin(charge)).toBe('https://api.example.test');
    expect(operationOrigin({ ...charge, servers: ['/v1'] })).toBeNull();
  });
});

describe('call_operation publish check (REQ-494 part three C)', () => {
  const definition = (params: Record<string, unknown>) => {
    const parsed = parseDefinition({
      id: 'wf_call_pin',
      name: 'Call pin',
      trigger: { type: 'manual' },
      entry: 'call',
      limits: { max_steps: 5 },
      nodes: [{ id: 'call', type: 'call_operation', params, next: null }],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return parsed.definition;
  };
  const key = operationKey('payments', 2, 'create_charge');
  const stored: PublishOperation = {
    method: 'post',
    paramsCheck: charge.paramsCheck,
    outputCheck: charge.outputCheck,
  };
  const errors = (
    params: Record<string, unknown>,
    operations?: ReadonlyMap<string, PublishOperation | null>,
  ) => {
    const res = validateDefinition(definition(params), pack, {
      extension,
      ...(operations === undefined ? {} : { operations }),
    });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path, e.message]);
  };
  const literal = {
    ...chargeParams,
    path: { customer: 'cus_1' },
    body: { amount: 5 },
  };

  it('REQ-494: an operation the workspace does not have is refused at publish', () => {
    expect(errors(literal, new Map([[key, null]]))).toEqual([
      [
        'invalid_operation',
        'nodes.0.params.operation',
        'payments v2 create_charge is not imported in this workspace; pick an operation again',
      ],
    ]);
  });

  it("REQ-494: a method other than the operation's is refused at publish", () => {
    expect(errors({ ...literal, method: 'PUT' }, new Map([[key, stored]]))).toEqual([
      ['invalid_operation', 'nodes.0.params.method', 'payments v2 create_charge is POST, not PUT'],
    ]);
  });

  it('REQ-494: literal values must pass the params check; templated ones wait for the run', () => {
    expect(errors(literal, new Map([[key, stored]]))).toEqual([]);
    const bad = errors({ ...literal, body: { amount: 0 } }, new Map([[key, stored]]));
    expect(bad).toHaveLength(1);
    expect(bad[0]?.slice(0, 2)).toEqual(['invalid_operation', 'nodes.0.params']);
    expect(bad[0]?.[2]).toContain('/body/amount');
    // A header named twice in another case can only fail at run time, so publish says so now.
    expect(
      errors(
        { ...literal, header: { 'X-Request-Tag': 'a', 'x-request-tag': 'b' } },
        new Map([[key, stored]]),
      ).map((e) => e[0]),
    ).toEqual(['invalid_operation']);
    expect(errors(chargeParams, new Map([[key, stored]]))).toEqual([]);
  });

  it("REQ-494: a stored check that won't compile is refused at publish", () => {
    for (const broken of [
      { ...stored, paramsCheck: 'not a schema' },
      { ...stored, outputCheck: 'not a schema' },
    ]) {
      expect(errors(chargeParams, new Map([[key, broken]])).map((e) => e[1])).toEqual([
        'nodes.0.params.operation',
      ]);
    }
  });

  it('REQ-494: with no operations read, or none for this pin, publish checks nothing more', () => {
    expect(errors({ ...literal, body: { amount: 0 } })).toEqual([]);
    expect(errors({ ...literal, body: { amount: 0 } }, new Map())).toEqual([]);
  });
});
