import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  definitionSecretNames,
  isSecretRef,
  literalOrigin,
  materializeSecrets,
  nodeSecretRefs,
} from '../../../src/secrets/secret-ref.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

function withNode(node: Record<string, unknown>): WorkflowDefinition {
  const result = parseDefinition({
    id: 'wf_refs',
    name: 'Refs',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [{ id: 'call', next: null, ...node }],
  });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.definition;
}

const call = (params: Record<string, unknown>) =>
  withNode({ type: 'http_request', params: { method: 'POST', url: 'https://x.test', ...params } });

const issues = (def: WorkflowDefinition, secrets = true) => {
  const res = validateDefinition(def, catalog, { secrets });
  return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
};

describe('secret references', () => {
  it('REQ-223: a reference is exactly {"$secret": NAME} with a valid name', () => {
    expect(isSecretRef({ $secret: 'STRIPE_KEY' })).toBe(true);
    for (const bad of [
      { $secret: 'bad-name' },
      { $secret: '1ST' },
      { $secret: 3 },
      { $secret: 'OK', version: 2 },
      ['$secret'],
      '$secret',
      null,
    ]) {
      expect(isSecretRef(bad)).toBe(false);
    }
  });

  it('REQ-223: only http_request header values and body references resolve, and a trigger pins each name once', () => {
    const def = call({
      headers: { Authorization: { $secret: 'API_TOKEN' }, 'X-Other': 'plain' },
      body: { auth: { token: { $secret: 'API_TOKEN' } }, list: [{ $secret: 'SIGNING_KEY' }] },
    });
    const node = def.nodes[0];
    if (node === undefined) throw new Error('no node');
    expect(nodeSecretRefs(node)).toEqual([
      { path: ['headers', 'Authorization'], name: 'API_TOKEN' },
      { path: ['body', 'auth', 'token'], name: 'API_TOKEN' },
      { path: ['body', 'list', '0'], name: 'SIGNING_KEY' },
    ]);
    expect(definitionSecretNames(def)).toEqual(['API_TOKEN', 'SIGNING_KEY']);
    // A reference in the URL, a nested header or another node type never resolves.
    const notify = withNode({
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: { $secret: 'API_TOKEN' } },
    });
    expect(definitionSecretNames(notify)).toEqual([]);
  });

  it('REQ-223: materialize replaces only the definition sites, never a reference a template rendered, and copies', () => {
    const def = call({ headers: { Authorization: { $secret: 'API_TOKEN' } }, body: '{{x}}' });
    const node = def.nodes[0];
    if (node === undefined) throw new Error('no node');
    const sites = nodeSecretRefs(node);
    // As if `{{trigger.body.x}}` rendered a caller's object into the body.
    const input = {
      method: 'POST',
      url: 'https://x.test',
      headers: { Authorization: { $secret: 'API_TOKEN' } },
      body: { stolen: { $secret: 'OTHER' } },
    };
    const out = materializeSecrets(
      input,
      sites,
      new Map([
        ['API_TOKEN', 'Bearer s3cret'],
        ['OTHER', 'x'],
      ]),
    );
    expect(out['headers']).toEqual({ Authorization: 'Bearer s3cret' });
    expect(out['body']).toEqual({ stolen: { $secret: 'OTHER' } });
    expect(input.headers.Authorization).toEqual({ $secret: 'API_TOKEN' });
  });

  it('REQ-223: with the store on, publish refuses a malformed reference or one where it would not resolve', () => {
    expect(issues(call({ headers: { Authorization: { $secret: 'API_TOKEN' } } }))).toEqual([]);
    expect(issues(call({ headers: { Authorization: { $secret: 'bad-name' } } }))).toEqual([
      ['invalid_secret_ref', 'nodes.0.params.headers.Authorization'],
    ]);
    expect(issues(call({ body: { a: { $secret: 'OK', extra: 1 } } }))).toEqual([
      ['invalid_secret_ref', 'nodes.0.params.body.a'],
    ]);
    expect(issues(call({ headers: { nested: { deeper: { $secret: 'OK' } } } }))).toEqual([
      ['invalid_secret_ref', 'nodes.0.params.headers.nested.deeper'],
    ]);
    const inNotify = withNode({
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: 'hi', extra: { $secret: 'OK' } },
    });
    expect(issues(inNotify)).toContainEqual(['invalid_secret_ref', 'nodes.0.params.extra']);
  });

  it('REQ-223: with the store off, a definition is v1 data and a $secret object is not checked', () => {
    expect(issues(call({ body: { a: { $secret: 'bad-name', extra: 1 } } }), false)).toEqual([]);
  });

  it('REQ-223: a node that sends a secret keeps a literal origin; no template may choose the host', () => {
    expect(literalOrigin('https://api.example.test/v1/{{trigger.body.id}}')).toBe(
      'https://api.example.test',
    );
    expect(literalOrigin('https://api.example.test')).toBe('https://api.example.test');
    for (const url of [
      '{{trigger.body.callback}}',
      'https://{{trigger.body.host}}/x',
      'https://api.example.test{{trigger.body.p}}',
      'https://user@api.example.test/x',
      'ftp://api.example.test/x',
      42,
    ]) {
      expect(literalOrigin(url), String(url)).toBeNull();
    }
    const ref = { Authorization: { $secret: 'API_TOKEN' } };
    expect(issues(call({ url: '{{trigger.body.callback}}', headers: ref }))).toEqual([
      ['invalid_secret_ref', 'nodes.0.params.url'],
    ]);
    expect(
      issues(call({ url: 'https://api.stripe.test{{trigger.body.p}}', headers: ref })),
    ).toEqual([['invalid_secret_ref', 'nodes.0.params.url']]);
    expect(
      issues(call({ url: 'https://api.example.test/{{trigger.body.p}}', headers: ref })),
    ).toEqual([]);
    // Without a reference a templated URL is as v1 allowed it.
    expect(issues(call({ url: '{{trigger.body.callback}}' }))).toEqual([]);
  });

  it('REQ-224: a webhook may name a signing secret with the store on, and dedupe only with signing and trigger keys', () => {
    const hook = (trigger: Record<string, unknown>) => {
      const r = parseDefinition({
        id: 'wf_hook',
        name: 'Hook',
        trigger: { type: 'webhook', secret: 's', ...trigger },
        entry: 'n',
        limits: { max_steps: 5 },
        nodes: [
          {
            id: 'n',
            type: 'notify',
            params: { channel: 'chat', to: '#x', message: 'm' },
            next: null,
          },
        ],
      });
      if (!r.ok) throw new Error(JSON.stringify(r.issues));
      return r.definition;
    };
    const codes = (
      def: WorkflowDefinition,
      opts: { secrets?: boolean; webhookDedupe?: boolean },
    ) => {
      const res = validateDefinition(def, catalog, opts);
      return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
    };
    const on = { secrets: true, webhookDedupe: true };
    expect(codes(hook({ signing_secret: 'HOOK', dedupe: true }), on)).toEqual([]);
    expect(codes(hook({ signing_secret: 'HOOK' }), {})).toEqual([
      ['unknown_trigger_config', 'trigger.signing_secret'],
    ]);
    expect(codes(hook({ signing_secret: 'HOOK', dedupe: true }), { secrets: true })).toEqual([
      ['unknown_trigger_config', 'trigger.dedupe'],
    ]);
    expect(codes(hook({ dedupe: false }), on)).toEqual([
      ['unknown_trigger_config', 'trigger.dedupe'],
    ]);
    expect(codes(hook({ signing_secret: '9bad' }), on)).toEqual([
      ['invalid_secret_ref', 'trigger.signing_secret'],
    ]);
  });
});
