import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SimulateRequest } from '@relay/contract';
import { loadCatalogs, operationKey, type CodeRunner, type PinnedOperation } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest } from '../../src/index.js';

const raw: unknown = JSON.parse(
  readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);
const catalogs = loadCatalogs(raw, { extension: true });
const extension = catalogs.extension;
if (extension === null) throw new Error('extension catalog not loaded');

const unused: CodeRunner = { run: () => Promise.reject(new Error('code runner was called')) };

const getCustomer: PinnedOperation = {
  method: 'GET',
  path: '/v1/customers/{customer}',
  servers: ['https://api.vendor.test/'],
  paramsCheck: {
    type: 'object',
    properties: {
      path: {
        type: 'object',
        properties: { customer: { type: 'string', maxLength: 5000 } },
        required: ['customer'],
        additionalProperties: false,
      },
      query: {
        type: 'object',
        properties: { expand: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false,
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  outputCheck: {
    type: 'object',
    properties: { id: { type: 'string' }, object: { enum: ['customer'] } },
    required: ['id', 'object'],
  },
};

const ops = new Map([[operationKey('vendor', 1, 'GetCustomer'), getCustomer]]);

const request = (extra: Record<string, unknown> = {}, operation = 'GetCustomer') =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_sim_op',
      name: 'sim op',
      trigger: { type: 'manual' },
      entry: 'lookup',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'lookup',
          type: 'call_operation',
          params: {
            integration: 'vendor',
            version: 1,
            operation,
            method: 'GET',
            path: { customer: '{{trigger.body.customer}}' },
            query: { expand: ['subscriptions'] },
            auth: { Authorization: { $connection: 'VENDOR' } },
          },
          next: null,
        },
      ],
    },
    trigger: { body: { customer: 'cus 1' } },
    ...extra,
  });

const options = (operations: ReadonlyMap<string, PinnedOperation> = ops) => ({
  validation: { secrets: true, connections: true },
  stepCeiling: DEFAULT_STEP_CEILING,
  code: { extension, runner: unused, runCreatedAtMs: 0, operations },
});

describe('call_operation in the simulator (G12, D-1881)', () => {
  it('REQ-494: a simulated step sends what a run would, with the connection marked, and checks the answer', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ http: { lookup: { status: 200, body: { id: 'cus_1', object: 'customer' } } } }),
      options(),
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      node_type: 'call_operation',
      status: 'succeeded',
      output: { status: 200, body: { id: 'cus_1', object: 'customer' } },
      sent: [
        {
          method: 'GET',
          url: 'https://api.vendor.test/v1/customers/cus%201?expand=subscriptions',
          headers: { authorization: '[connection VENDOR]' },
        },
      ],
    });
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it("REQ-494: an answer the spec doesn't allow fails the simulated step as output_mismatch", async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ http: { lookup: { status: 200, body: { id: 'cus_1', object: 'invoice' } } } }),
      options(),
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      status: 'failed',
      error: { code: 'output_mismatch' },
    });
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'failed' });
  });

  it('REQ-494: with no fixture the call gets 200 {} and the output check still applies', async () => {
    const result = await simulateRequest(catalogs.pack, request(), options());
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      status: 'failed',
      error: { code: 'output_mismatch' },
      sent: [{ method: 'GET' }],
    });
  });

  it('REQ-494: a pin the api found no row for fails as not imported, sending nothing', async () => {
    const result = await simulateRequest(catalogs.pack, request({}, 'DeleteCustomer'), options());
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      status: 'failed',
      error: { code: 'operation_unavailable' },
      sent: [],
    });
    expect(result.events[0]?.type === 'step' && result.events[0].error?.message).toMatch(
      /vendor v1 DeleteCustomer is not imported/,
    );
  });

  it('REQ-494: params the operation refuses fail before anything is sent', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ trigger: { body: { customer: 'x'.repeat(5001) } } }),
      options(),
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      status: 'failed',
      error: { code: 'invalid_params' },
      sent: [],
    });
  });

  it('REQ-494: an upstream error status retries on the virtual clock as the worker would', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ http: { lookup: { status: 503, body: { error: 'busy' } } } }),
      options(),
    );
    if (!result.ok) throw new Error(result.refusal.message);
    const statuses = result.events.flatMap((e) => (e.type === 'step' ? [e.status] : []));
    expect(statuses[0]).toBe('retry');
    expect(statuses.at(-1)).toBe('failed');
  });
});

describe('connection marks in the simulator (D-1881)', () => {
  it("REQ-460: an http_request header holding a connection shows the connection's name, never a credential", async () => {
    const result = await simulateRequest(
      catalogs.pack,
      SimulateRequest.parse({
        definition: {
          id: 'wf_sim_conn',
          name: 'sim conn',
          trigger: { type: 'manual' },
          entry: 'post',
          limits: { max_steps: 5 },
          nodes: [
            {
              id: 'post',
              type: 'http_request',
              params: {
                method: 'POST',
                url: 'https://api.vendor.test/orders',
                headers: { Authorization: { $connection: 'SHOP' } },
                body: { order: 'ord_1' },
              },
              next: null,
            },
          ],
        },
        trigger: { body: {} },
      }),
      options(),
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      status: 'succeeded',
      sent: [{ headers: { Authorization: '[connection SHOP]' } }],
    });
  });

  it("REQ-460: a header spelled like the connection's is refused before simulating, as publish refuses it", async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({
        definition: {
          ...request().definition,
          nodes: [
            {
              ...request().definition.nodes[0],
              params: {
                ...request().definition.nodes[0]?.params,
                auth: { Authorization: { $connection: 'VENDOR' }, authorization: 'Bearer literal' },
              },
            },
          ],
        },
        http: { lookup: { status: 200, body: { id: 'cus_1', object: 'customer' } } },
      }),
      options(),
    );
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.refusal.message).toMatch(/repeats a header a connection fills/);
  });
});
