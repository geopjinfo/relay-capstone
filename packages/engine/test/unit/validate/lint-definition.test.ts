import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import { lintDefinition } from '../../../src/validate/lint-definition.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { approvalWitness } from '../../../src/validate/graph.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

function withUrls(...urls: unknown[]): WorkflowDefinition {
  const nodes = urls.map((url, i) => ({
    id: `h${String(i)}`,
    type: 'http_request',
    params: { method: 'GET', url },
    next: i + 1 < urls.length ? `h${String(i + 1)}` : null,
  }));
  const result = parseDefinition({
    id: 'wf_lint',
    name: 'Lint',
    trigger: { type: 'manual' },
    entry: 'h0',
    limits: { max_steps: 10 },
    nodes,
  });
  if (!result.ok) throw new Error(`fixture does not parse: ${JSON.stringify(result.issues)}`);
  return result.definition;
}

const flagged = (url: string) => lintDefinition(withUrls(url)).map((f) => f.code);

describe('lint (REQ-573, D-382)', () => {
  it('REQ-573: a template in the scheme, userinfo, host or port of an http_request url is flagged', () => {
    for (const url of [
      '{{trigger.body.base}}/orders',
      '{{trigger.body.scheme}}://api.example.test/orders',
      'https://{{trigger.body.host}}/orders',
      'https://api.{{trigger.body.tenant}}.example.test/orders',
      'https://{{trigger.body.user}}@api.example.test/orders',
      'https://api.example.test:{{trigger.body.port}}/orders',
      // Right where the host ends, a value like `@evil.test` or `.evil.test` moves the host.
      'https://api.example.test{{trigger.body.suffix}}',
      'HTTPS://{{trigger.body.host}}/orders',
      '{{trigger.body.url}}',
      'https://[::1]:{{trigger.body.port}}/x',
      'https://api.example.test\\{{trigger.body.x}}',
    ]) {
      expect(flagged(url), url).toEqual(['templated_url_origin']);
    }
  });

  it('REQ-573: a literal origin with templates only in the path, query or fragment is not flagged', () => {
    for (const url of [
      'https://api.example.test/orders/{{trigger.body.order_id}}',
      'https://api.example.test?q={{trigger.body.q}}',
      'https://api.example.test#{{trigger.body.anchor}}',
      'https://[::1]/{{trigger.body.x}}',
      'http://localhost:9210/orders/ord_2001',
      'not a url at all',
    ]) {
      expect(flagged(url), url).toEqual([]);
    }
  });

  it('REQ-573: a finding names its node and the url path', () => {
    const def = withUrls('https://api.example.test/ok', 'https://{{trigger.body.host}}/x');
    const found = lintDefinition(def);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: 'templated_url_origin',
      path: 'nodes.1.params.url',
      nodeId: 'h1',
    });
    expect(found[0]?.message).toContain('write the scheme and host literally');
  });

  it('REQ-573: lint never changes what publish answers, and the seeds have no findings', () => {
    const def = withUrls('https://{{trigger.body.host}}/x');
    // Publish is structural (REQ-312): a publishable definition stays valid with the same warnings.
    const published = validateDefinition(def, catalog);
    expect(published.ok).toBe(true);
    expect(lintDefinition(def)).toHaveLength(1);
    expect(JSON.stringify(published)).not.toContain('templated_url_origin');
    for (const seed of loadSeedWorkflows(readPackJson('seed_workflows.json'))) {
      expect(lintDefinition(seed), seed.id).toEqual([]);
    }
  });
});

function def(nodes: unknown[], extra: Record<string, unknown> = {}): WorkflowDefinition {
  const result = parseDefinition({
    id: 'wf_lint312',
    name: 'Lint',
    trigger: { type: 'manual' },
    entry: 'a',
    limits: { max_steps: 20 },
    nodes,
    ...extra,
  });
  if (!result.ok) throw new Error(`fixture does not parse: ${JSON.stringify(result.issues)}`);
  return result.definition;
}

const AI_SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['refund', 'question'] } },
  required: ['category'],
  additionalProperties: false,
};
const codes = (d: WorkflowDefinition, outputFields?: ReadonlyMap<string, readonly string[]>) =>
  lintDefinition(d, { catalog, ...(outputFields === undefined ? {} : { outputFields }) }).map(
    (f) => [f.code, f.path, f.nodeId],
  );

describe('lint for the builder (REQ-312, D-532)', () => {
  it('REQ-312: a template reading a node that never runs first, or runs first on some paths only', () => {
    const d = def([
      {
        id: 'a',
        type: 'condition',
        params: { left: '{{trigger.body.x}}', op: 'equals', right: '1' },
        on_true: 'b',
        on_false: 'c',
      },
      { id: 'b', type: 'notify', params: { channel: 'chat', to: '#x', message: 'b' }, next: 'c' },
      {
        id: 'c',
        type: 'notify',
        params: {
          channel: 'chat',
          to: '#x',
          message:
            '{{nodes.b.output.delivered}} {{nodes.d.output.delivered}} {{nodes.a.output.result}}',
        },
        next: 'd',
      },
      { id: 'd', type: 'notify', params: { channel: 'chat', to: '#x', message: 'd' }, next: null },
    ]);
    expect(codes(d)).toEqual([
      ['template_some_paths', 'nodes.2.params.message', 'c'],
      ['template_unresolvable', 'nodes.2.params.message', 'c'],
    ]);
  });

  it('REQ-312: a value that only exists after the step has run once is unresolvable', () => {
    const self = def([
      {
        id: 'a',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: '{{nodes.a.output.delivered}}' },
        next: 'a',
      },
    ]);
    expect(codes(self).map((c) => c[0])).toContain('template_unresolvable');
    const loopBack = def([
      {
        id: 'a',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: '{{nodes.b.output.delivered}}' },
        next: 'b',
      },
      { id: 'b', type: 'notify', params: { channel: 'chat', to: '#x', message: 'b' }, next: 'a' },
    ]);
    expect(codes(loopBack).map((c) => c[0])).toContain('template_unresolvable');
    // Inside a loop, a value from earlier in the same pass is always there.
    const pass = def(
      [
        { id: 'a', type: 'notify', params: { channel: 'chat', to: '#x', message: 'a' }, next: 'b' },
        {
          id: 'b',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: '{{nodes.a.output.delivered}}' },
          next: 'a',
        },
      ],
      { limits: { max_steps: 5 } },
    );
    expect(codes(pass).map((c) => c[0])).toEqual(['step_cap_too_low']);
  });

  it('REQ-312: approval context counts only approvals a run reaches, once per field', () => {
    const d = def([
      {
        id: 'a',
        type: 'condition',
        params: { left: '1', op: 'equals', right: '1' },
        on_true: 'g1',
        on_false: 'g2',
      },
      { id: 'g1', type: 'approval', params: { message: 'm' }, next: 'r' },
      { id: 'g2', type: 'approval', params: { message: 'm' }, next: 'r' },
      {
        id: 'r',
        type: 'order_action',
        params: { action: 'refund', order_id: '{{trigger.body.id}}' },
        next: null,
      },
      { id: 'dead', type: 'approval', params: { message: 'm' }, next: 'r2' },
      {
        id: 'r2',
        type: 'order_action',
        params: { action: 'refund', order_id: '{{trigger.body.id}}' },
        next: null,
      },
    ]);
    const found = codes(d).filter((c) => c[0] === 'approval_context_missing');
    // r once, though two approvals lead to it; r2 only through an approval that never runs.
    expect(found).toEqual([['approval_context_missing', 'nodes.3.params.order_id', 'r']]);
  });

  it('REQ-312: a template naming an output field the source never answers with', () => {
    const d = def([
      { id: 'a', type: 'ai', params: { prompt: 'p', output_schema: AI_SCHEMA }, next: 'b' },
      {
        id: 'b',
        type: 'notify',
        params: {
          channel: 'chat',
          to: '#x',
          message: '{{nodes.a.output.categry}} {{nodes.a.output.category}}',
        },
        next: 'c',
      },
      {
        id: 'c',
        type: 'notify',
        params: {
          channel: 'chat',
          to: '#x',
          message: '{{nodes.b.output.sent}} {{nodes.b.output.delivered}}',
        },
        next: null,
      },
    ]);
    expect(codes(d)).toEqual([['template_unknown_field', 'nodes.1.params.message', 'b']]);
    const outputs = new Map([['notify', ['delivered', 'notification_id']]]);
    expect(codes(d, outputs)).toEqual([
      ['template_unknown_field', 'nodes.1.params.message', 'b'],
      ['template_unknown_field', 'nodes.2.params.message', 'c'],
    ]);
  });

  describe('http_request fields reads (REQ-465, #413)', () => {
    const flow = (params: Record<string, unknown>, read: string) =>
      def([
        {
          id: 'a',
          type: 'http_request',
          params: { method: 'GET', url: 'https://example.com/x', ...params },
          next: 'b',
        },
        {
          id: 'b',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: read },
          next: null,
        },
      ]);
    const run = (d: WorkflowDefinition, on = true) =>
      lintDefinition(d, { catalog, ...(on ? { httpRequestParams: true } : {}) }).map((f) => [
        f.code,
        f.path,
        f.nodeId,
      ]);
    const mapped = { response: { order_id: '/data/id', total: '/data/total' } };

    it('REQ-465: a read of a key the response mapping lacks warns', () => {
      expect(run(flow(mapped, '{{nodes.a.output.fields.ordr_id}}'))).toEqual([
        ['template_unknown_field', 'nodes.1.params.message', 'b'],
      ]);
    });

    it('REQ-465: a read of a mapped key is clean', () => {
      expect(
        run(flow(mapped, '{{nodes.a.output.fields.order_id}} {{nodes.a.output.fields.total}}')),
      ).toEqual([]);
    });

    it('REQ-465: a step without a response mapping is clean', () => {
      expect(run(flow({}, '{{nodes.a.output.fields.anything}}'))).toEqual([]);
    });

    it('REQ-465: with the feature off nothing is flagged', () => {
      expect(run(flow(mapped, '{{nodes.a.output.fields.ordr_id}}'), false)).toEqual([]);
    });

    describe('with the catalog output fields, as the api lints (#1271)', () => {
      const outputFields = new Map([['http_request', ['status', 'body']]]);
      const messages = (d: WorkflowDefinition) =>
        lintDefinition(d, { catalog, outputFields, httpRequestParams: true }).map((f) => [
          f.code,
          f.message,
        ]);

      it('REQ-465: a mapped key read is clean, so the catalog list never hides `fields`', () => {
        expect(messages(flow(mapped, '{{nodes.a.output.fields.order_id}}'))).toEqual([]);
      });

      it('REQ-465: an unmapped key read warns once, about the mapping', () => {
        expect(messages(flow(mapped, '{{nodes.a.output.fields.ordr_id}}'))).toEqual([
          [
            'template_unknown_field',
            '{{nodes.a.output.fields.ordr_id}} reads response field "ordr_id", but the response mapping of "a" maps "order_id", "total"',
          ],
        ]);
      });

      it('REQ-465: with no mapping a fields read warns, since the output then has no fields', () => {
        expect(messages(flow({}, '{{nodes.a.output.fields.anything}}'))).toEqual([
          [
            'template_unknown_field',
            '{{nodes.a.output.fields.anything}} reads output field "fields", but "a" answers with "status", "body"',
          ],
        ]);
      });
    });

    it('REQ-465: a long mapping names its first 10 keys and counts the rest', () => {
      const keys = Array.from({ length: 50 }, (_, i) => `k${String(i)}`);
      const [finding] = lintDefinition(
        flow(
          { response: Object.fromEntries(keys.map((k) => [k, '/x'])) },
          '{{nodes.a.output.fields.nope}}',
        ),
        { catalog, httpRequestParams: true },
      );
      expect(finding?.message).toBe(
        `{{nodes.a.output.fields.nope}} reads response field "nope", but the response mapping of "a" maps ${keys
          .slice(0, 10)
          .map((k) => `"${k}"`)
          .join(', ')} and 40 more`,
      );
    });

    // The cap's edge: 10 keys are all named with no count, the 11th is the first one counted.
    it.each([
      [9, '"k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8"'],
      [10, '"k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9"'],
      [11, '"k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9" and 1 more'],
    ])('REQ-465: a mapping of %i keys names them as the cap allows', (length, named) => {
      const keys = Array.from({ length }, (_, i) => `k${String(i)}`);
      const [finding] = lintDefinition(
        flow(
          { response: Object.fromEntries(keys.map((k) => [k, '/x'])) },
          '{{nodes.a.output.fields.nope}}',
        ),
        { catalog, httpRequestParams: true },
      );
      expect(finding?.message).toBe(
        `{{nodes.a.output.fields.nope}} reads response field "nope", but the response mapping of "a" maps ${named}`,
      );
    });
  });

  it('REQ-312: approval_context_missing when the sensitive step uses data the approver never sees', () => {
    const nodes = (message: string) => [
      { id: 'a', type: 'approval', params: { message }, next: 'b' },
      {
        id: 'b',
        type: 'order_action',
        params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
        next: null,
      },
    ];
    expect(codes(def(nodes('Refund please')))).toEqual([
      ['approval_context_missing', 'nodes.1.params.order_id', 'b'],
    ]);
    expect(codes(def(nodes('Refund order {{ trigger.body.order_id }}?')))).toEqual([]);
    // A literal order id needs nothing shown.
    const literal = def([
      { id: 'a', type: 'approval', params: { message: 'ok?' }, next: 'b' },
      {
        id: 'b',
        type: 'order_action',
        params: { action: 'refund', order_id: 'ord_1' },
        next: null,
      },
    ]);
    expect(codes(literal)).toEqual([]);
  });

  it('REQ-312: condition_not_numeric for a literal or an AI choice that is never a number', () => {
    const d = def([
      { id: 'a', type: 'ai', params: { prompt: 'p', output_schema: AI_SCHEMA }, next: 'b' },
      {
        id: 'b',
        type: 'condition',
        params: { left: '{{nodes.a.output.category}}', op: 'greater_than', right: 'ten' },
        on_true: 'c',
        on_false: 'c',
      },
      {
        id: 'c',
        type: 'condition',
        params: { left: '{{trigger.body.amount}}', op: 'less_than', right: '100.5' },
        on_true: null,
        on_false: null,
      },
    ]);
    expect(codes(d)).toEqual([
      ['condition_not_numeric', 'nodes.1.params.left', 'b'],
      ['condition_not_numeric', 'nodes.1.params.right', 'b'],
    ]);
  });

  it('REQ-312: unreachable_node and step_cap_too_low', () => {
    const d = def(
      [
        { id: 'a', type: 'delay', params: { seconds: 0 }, next: 'b' },
        { id: 'b', type: 'delay', params: { seconds: 0 }, next: 'c' },
        { id: 'c', type: 'delay', params: { seconds: 0 }, next: null },
        { id: 'z', type: 'delay', params: { seconds: 0 }, next: 'a' },
      ],
      { limits: { max_steps: 2 } },
    );
    expect(lintDefinition(d, { catalog }).map((f) => [f.code, f.path, f.nodeId])).toEqual([
      ['unreachable_node', 'nodes.3', 'z'],
      ['step_cap_too_low', 'limits.max_steps', null],
    ]);
    const ok = def(d.nodes.slice(0, 3), { limits: { max_steps: 3 } });
    expect(lintDefinition(ok, { catalog })).toEqual([]);
  });

  it('REQ-312: publish never runs the new lint, and the seeds stay clean with the catalog', () => {
    const d = def([
      { id: 'a', type: 'approval', params: { message: 'go?' }, next: 'b' },
      {
        id: 'b',
        type: 'order_action',
        params: { action: 'refund', order_id: '{{trigger.body.id}}' },
        next: null,
      },
      { id: 'z', type: 'delay', params: { seconds: 1 }, next: null },
    ]);
    const published = validateDefinition(d, catalog);
    expect(published.ok).toBe(true);
    expect(lintDefinition(d, { catalog }).length).toBe(2);
    for (const code of ['approval_context_missing', 'unreachable_node']) {
      expect(JSON.stringify(published)).not.toContain(code);
    }
    for (const seed of loadSeedWorkflows(readPackJson('seed_workflows.json'))) {
      expect(lintDefinition(seed, { catalog }), seed.id).toEqual([]);
    }
  });
});

describe('approval witness paths (REQ-312)', () => {
  it('REQ-312: each approval warning publish gives has a shortest path of node ids', () => {
    const d = def([
      {
        id: 'a',
        type: 'condition',
        params: { left: '1', op: 'equals', right: '1' },
        on_true: 'g',
        on_false: 'r1',
      },
      { id: 'g', type: 'approval', params: { message: 'm' }, next: 'r1' },
      { id: 'r1', type: 'order_action', params: { action: 'refund', order_id: 'o' }, next: 'r2' },
      { id: 'r2', type: 'order_action', params: { action: 'refund', order_id: 'o' }, next: null },
    ]);
    const published = validateDefinition(d, catalog);
    const warned = published.warnings.filter((w) => w.code.startsWith('approval_'));
    expect(warned.map((w) => [w.code, w.path])).toEqual([
      ['approval_path_missing', 'nodes.2'],
      ['approval_path_missing', 'nodes.3'],
      ['approval_already_used', 'nodes.3'],
    ]);
    expect(approvalWitness(d, catalog, 'approval_path_missing', 2)).toEqual(['a', 'r1']);
    expect(approvalWitness(d, catalog, 'approval_path_missing', 3)).toEqual(['a', 'r1', 'r2']);
    expect(approvalWitness(d, catalog, 'approval_already_used', 3)).toEqual(['a', 'g', 'r1', 'r2']);
    expect(approvalWitness(d, catalog, 'approval_already_used', 2)).toBeNull();
  });
});

function webhook(trigger: Record<string, unknown>): WorkflowDefinition {
  const result = parseDefinition({
    id: 'wf_hook',
    name: 'Hook',
    trigger: { type: 'webhook', secret: 'shh', signing_secret: 'hook_key', ...trigger },
    entry: 'wait',
    limits: { max_steps: 5 },
    nodes: [{ id: 'wait', type: 'delay', params: { seconds: 1 }, next: null }],
  });
  if (!result.ok) throw new Error(`fixture does not parse: ${JSON.stringify(result.issues)}`);
  return result.definition;
}

describe('lint for vendor webhook replay (REQ-469)', () => {
  it('REQ-469: a github or intercom signed trigger without dedupe is flagged on trigger.dedupe', () => {
    for (const scheme of ['github', 'intercom']) {
      for (const extra of [{}, { dedupe: false }]) {
        const findings = lintDefinition(webhook({ signature_scheme: scheme, ...extra }));
        expect(findings, scheme).toEqual([
          expect.objectContaining({
            code: 'webhook_replayable',
            path: 'trigger.dedupe',
            nodeId: null,
          }),
        ]);
        expect(findings[0]?.message).toContain(scheme);
        expect(findings[0]?.message).toContain('dedupe');
      }
    }
  });

  it('REQ-469: dedupe on, a timestamped scheme, or no scheme is not flagged', () => {
    for (const trigger of [
      { signature_scheme: 'github', dedupe: true },
      { signature_scheme: 'intercom', dedupe: true },
      { signature_scheme: 'stripe' },
      { signature_scheme: 'zendesk' },
      { signature_scheme: 'standard_webhooks' },
      {},
    ]) {
      expect(
        lintDefinition(webhook(trigger)).map((f) => f.code),
        JSON.stringify(trigger),
      ).toEqual([]);
    }
  });

  it('REQ-469: a non-webhook trigger with a github scheme is not flagged', () => {
    expect(
      lintDefinition(webhook({ type: 'manual', signature_scheme: 'github' })).map((f) => f.code),
    ).toEqual([]);
  });

  it('REQ-469: publish still accepts a github trigger without dedupe', () => {
    const published = validateDefinition(webhook({ signature_scheme: 'github' }), catalog, {
      secrets: true,
    });
    expect(published).toEqual(expect.objectContaining({ ok: true }));
  });
});
