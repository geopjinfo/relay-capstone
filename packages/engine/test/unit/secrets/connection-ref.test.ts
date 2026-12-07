import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  connectionSecretRef,
  definitionConnectionNames,
  isConnectionRef,
  materializeConnections,
  nodeConnectionRefs,
} from '../../../src/secrets/connection-ref.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

function withNodes(nodes: Record<string, unknown>[]): WorkflowDefinition {
  const result = parseDefinition({
    id: 'wf_conn_refs',
    name: 'Connection refs',
    trigger: { type: 'manual' },
    entry: nodes[0]?.['id'],
    limits: { max_steps: 5 },
    nodes,
  });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.definition;
}

const call = (params: Record<string, unknown>, id = 'call', next: string | null = null) =>
  withNodes([
    {
      id,
      next,
      type: 'http_request',
      params: { method: 'POST', url: 'https://x.test/a', ...params },
    },
  ]);

const issues = (def: WorkflowDefinition, connections = true) => {
  const res = validateDefinition(def, catalog, { connections });
  return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
};

describe('connection references', () => {
  it('REQ-460: a reference is exactly {"$connection": NAME} with a valid name', () => {
    expect(isConnectionRef({ $connection: 'crm' })).toBe(true);
    for (const bad of [
      { $connection: '' },
      { $connection: '9crm' },
      { $connection: 'crm', extra: 1 },
      { $connection: 3 },
      { $connection: 'a'.repeat(65) },
      ['$connection'],
      null,
      'crm',
    ]) {
      expect(isConnectionRef(bad)).toBe(false);
    }
  });

  it('REQ-460: publish accepts a reference as an http_request header value with a literal origin', () => {
    expect(issues(call({ headers: { Authorization: { $connection: 'crm' } } }))).toEqual([]);
  });

  it('REQ-460: publish refuses a reference anywhere but a header value', () => {
    const def = call({
      headers: { Authorization: 'x' },
      body: { token: { $connection: 'crm' } },
    });
    expect(issues(def)).toEqual([['invalid_connection_ref', 'nodes.0.params.body.token']]);
    const inList = call({
      headers: { Authorization: 'x' },
      body: { items: [{ $connection: 'crm' }] },
    });
    expect(issues(inList)).toEqual([['invalid_connection_ref', 'nodes.0.params.body.items.0']]);
    const notify = withNodes([
      {
        id: 'n',
        next: null,
        type: 'notify',
        params: { channel: 'chat', message: 'hi', to: { $connection: 'crm' } },
      },
    ]);
    expect(issues(notify).map(([code]) => code)).toContain('invalid_connection_ref');
  });

  it('REQ-460: publish refuses a malformed reference', () => {
    expect(issues(call({ headers: { Authorization: { $connection: 'crm', also: 1 } } }))).toEqual([
      ['invalid_connection_ref', 'nodes.0.params.headers.Authorization'],
    ]);
  });

  it('REQ-460: publish refuses a reference when the url origin is templated', () => {
    const def = withNodes([
      {
        id: 'call',
        next: null,
        type: 'http_request',
        params: {
          method: 'POST',
          url: '{{trigger.body.host}}/a',
          headers: { Authorization: { $connection: 'crm' } },
        },
      },
    ]);
    expect(issues(def)).toContainEqual(['invalid_connection_ref', 'nodes.0.params.url']);
  });

  it('REQ-465: publish refuses a second spelling of a header a connection fills', () => {
    const def = call({
      headers: { Authorization: { $connection: 'crm' }, authorization: 'Bearer mine' },
    });
    expect(issues(def)).toEqual([
      ['invalid_connection_ref', 'nodes.0.params.headers.authorization'],
    ]);
    // Whichever comes first, the error names the author's own value.
    const before = call({
      headers: { authorization: 'Bearer mine', Authorization: { $connection: 'crm' } },
    });
    expect(issues(before)).toEqual([
      ['invalid_connection_ref', 'nodes.0.params.headers.authorization'],
    ]);
    const twoRefs = call({
      headers: { Authorization: { $connection: 'crm' }, AUTHORIZATION: { $connection: 'other' } },
    });
    expect(issues(twoRefs)).toEqual([
      ['invalid_connection_ref', 'nodes.0.params.headers.AUTHORIZATION'],
    ]);
    // Other headers may differ only in case from each other; only a connection's header is owned.
    expect(
      issues(call({ headers: { Authorization: { $connection: 'crm' }, 'X-A': '1', 'x-a': '2' } })),
    ).toEqual([]);
  });

  it('REQ-460: with connections off, a $connection object is ordinary data', () => {
    const def = call({ body: { token: { $connection: 'crm', also: 1 } } });
    expect(issues(def, false)).toEqual([]);
  });

  it('REQ-460: refs come from the definition, sorted and once each', () => {
    const def = withNodes([
      {
        id: 'a',
        next: 'b',
        type: 'http_request',
        params: {
          method: 'GET',
          url: 'https://x.test',
          headers: { Authorization: { $connection: 'zeta' } },
        },
      },
      {
        id: 'b',
        next: null,
        type: 'http_request',
        params: {
          method: 'GET',
          url: 'https://x.test',
          headers: { Authorization: { $connection: 'alpha' }, 'X-Key': { $connection: 'zeta' } },
          body: { not: { $connection: 'body_only' } },
        },
      },
    ]);
    expect(definitionConnectionNames(def)).toEqual(['alpha', 'zeta']);
    const node = def.nodes[1];
    if (node === undefined) throw new Error('missing node');
    expect(nodeConnectionRefs(node)).toEqual([
      { group: 'headers', header: 'Authorization', name: 'alpha' },
      { group: 'headers', header: 'X-Key', name: 'zeta' },
    ]);
  });

  it('REQ-460: materializing replaces only headers that still hold the same reference, without mutating the input', () => {
    const input = {
      url: 'https://x.test',
      headers: { Authorization: { $connection: 'crm' }, 'X-Key': 'templated' },
    };
    const out = materializeConnections(
      input,
      [
        { group: 'headers', header: 'Authorization', name: 'crm' },
        { group: 'headers', header: 'X-Key', name: 'crm' },
      ],
      new Map([
        ['Authorization', 'Bearer t'],
        ['X-Key', 'k'],
      ]),
    );
    expect(out['headers']).toEqual({ Authorization: 'Bearer t', 'X-Key': 'templated' });
    expect(input.headers.Authorization).toEqual({ $connection: 'crm' });
  });

  it('REQ-494: a call_operation reference sits in auth, and materializing fills only auth', () => {
    const def = withNodes([
      {
        id: 'op',
        next: null,
        type: 'call_operation',
        params: {
          integration: 'Pay',
          version: 1,
          operation: 'create',
          method: 'POST',
          header: { 'X-Tag': { $connection: 'not_here' } },
          auth: { Authorization: { $connection: 'pay' } },
        },
      },
    ]);
    const node = def.nodes[0];
    if (node === undefined) throw new Error('missing node');
    expect(nodeConnectionRefs(node)).toEqual([
      { group: 'auth', header: 'Authorization', name: 'pay' },
    ]);
    const input = { header: { 'X-Tag': 't' }, auth: { Authorization: { $connection: 'pay' } } };
    const out = materializeConnections(
      input,
      [{ group: 'auth', header: 'Authorization', name: 'pay' }],
      new Map([['Authorization', 'Bearer p']]),
    );
    expect(out).toEqual({ header: { 'X-Tag': 't' }, auth: { Authorization: 'Bearer p' } });
    expect(input.auth.Authorization).toEqual({ $connection: 'pay' });
  });

  it('REQ-460: a connection seals under a name no secret can have', () => {
    expect(connectionSecretRef('ws_1', 'crm', 3)).toEqual({
      workspaceId: 'ws_1',
      name: 'connection:crm',
      version: 3,
    });
  });
});
