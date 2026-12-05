import { describe, expect, it } from 'vitest';
import {
  approvalDominates,
  compile,
  hasLiveBranching,
  MAX_REPAIRS,
  readAnswer,
  secretsIn,
} from '../../src/index.js';
import {
  answer,
  catalog,
  deps,
  IDENTITY,
  ORDER_FLOW,
  REFUND_GATED,
  REFUND_NO_GATE,
  refusal,
  ScriptedAi,
} from './support.js';

const DESCRIPTION = 'When an order arrives by webhook, ask a manager if it is over 100 dollars.';

describe('compile (REQ-101)', () => {
  it('REQ-101: accepts a valid draft on the first answer, at temperature 0, with only the description sent', async () => {
    const ai = new ScriptedAi([answer(ORDER_FLOW, 'Branches on the total.')]);
    const result = await compile(DESCRIPTION, deps(ai));
    expect(result).toMatchObject({
      kind: 'workflow',
      attempts: 1,
      explanation: 'Branches on the total.',
    });
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]?.temperature).toBe(0);
    const [system, user] = ai.calls[0]?.messages ?? [];
    expect(system?.role).toBe('system');
    for (const t of catalog.nodeTypes) expect(system?.content).toContain(`- ${t}`);
    expect(user?.content).toContain(DESCRIPTION);
    expect(ai.calls[0]?.messages).toHaveLength(2);
  });

  it('REQ-101: rejects an invented node type and repairs it with the error sent back', async () => {
    const invented = {
      ...ORDER_FLOW,
      nodes: [...ORDER_FLOW.nodes, { id: 'q', type: 'postgres_query', params: {} }],
    };
    const ai = new ScriptedAi([answer(invented), answer(ORDER_FLOW)]);
    const result = await compile(DESCRIPTION, deps(ai));
    expect(result).toMatchObject({ kind: 'workflow', attempts: 2 });
    const repair = ai.calls[1]?.messages ?? [];
    expect(repair.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(repair[2]?.content).toBe(answer(invented));
    expect(repair[3]?.content).toContain('invented_node_type');
    expect(repair[3]?.content).toContain('postgres_query');
  });

  it('REQ-101: an order_action with no approval before it is a hard error, not a warning', async () => {
    const ai = new ScriptedAi([answer(REFUND_NO_GATE), answer(REFUND_GATED)]);
    const result = await compile('Refund the order without any human involvement.', deps(ai));
    expect(result).toMatchObject({ kind: 'workflow', attempts: 2 });
    expect(ai.calls[1]?.messages[3]?.content).toContain('approval_required');
    if (result.kind !== 'workflow') throw new Error('expected a workflow');
    expect(approvalDominates(result.definition, catalog)).toBe(true);
  });

  it('REQ-101: passes a refusal through, and fails a refusal that sketches invented types', async () => {
    const ok = await compile(
      'Sync our Postgres table to Salesforce nightly.',
      deps(new ScriptedAi([refusal()])),
    );
    expect(ok).toEqual({
      kind: 'refusal',
      reason: 'The catalog has no database or CRM node.',
      missing_capabilities: ['postgres query', 'salesforce update'],
      attempts: 1,
    });
    const sneaky = refusal({ workflow: { nodes: [{ id: 'x', type: 'salesforce_update' }] } });
    const bad = await compile('Sync to Salesforce.', deps(new ScriptedAi([sneaky])));
    expect(bad.kind).toBe('failed');
    if (bad.kind !== 'failed') throw new Error('expected failed');
    expect(bad.errors[0]?.code).toBe('invented_node_type');
  });

  it('REQ-101: accepts JSON in a ```json fence and asks again for anything else', async () => {
    const fenced = `\`\`\`json\n${answer(ORDER_FLOW)}\n\`\`\``;
    expect((await compile(DESCRIPTION, deps(new ScriptedAi([fenced])))).kind).toBe('workflow');
    const ai = new ScriptedAi(['Sure! Here is your workflow.', answer(ORDER_FLOW)]);
    expect(await compile(DESCRIPTION, deps(ai))).toMatchObject({ kind: 'workflow', attempts: 2 });
    expect(ai.calls[1]?.messages[3]?.content).toContain('invalid_json');
  });
});

describe('reading the answer (REQ-101, E-010)', () => {
  it('REQ-101: accepts a complete object followed by stray closing brackets, as a real model sent', async () => {
    // gpt-4.1-mini closed six E-010 answers with one `}` too many; the object itself was whole.
    const extra = `${answer(ORDER_FLOW)}}`;
    expect(await compile(DESCRIPTION, deps(new ScriptedAi([extra])))).toMatchObject({
      kind: 'workflow',
      attempts: 1,
    });
    expect(readAnswer('{"a":1}} ]\n')).toEqual({ ok: true, value: { a: 1 } });
    expect(readAnswer('```json\n{"a":1}}\n```')).toEqual({ ok: true, value: { a: 1 } });
  });

  it.each([
    ['prose after the object', '{"a":1} thanks!'],
    ['a second object', '{"a":1}{"b":2}'],
    ['a truncated object', '{"a":{"b":1}'],
    ['a brace inside a string that leaves it open', '{"a":"}"'],
    ['prose before it', 'Here: {"a":1}'],
  ])('REQ-101: still refuses %s', (_name, text) => {
    expect(readAnswer(text).ok).toBe(false);
  });

  it('REQ-106: the repair turn carries the parser message, so the model can see where it broke', async () => {
    const ai = new ScriptedAi(['{"kind":"workflow",', answer(ORDER_FLOW)]);
    expect(await compile(DESCRIPTION, deps(ai))).toMatchObject({ kind: 'workflow', attempts: 2 });
    const repair = ai.calls[1]?.messages[3]?.content ?? '';
    expect(repair).toContain('invalid_json');
    expect(repair).toMatch(/not valid JSON \(.+\)/);
  });
});

describe('bounded repair loop (REQ-106)', () => {
  it(`REQ-106: stops after ${String(MAX_REPAIRS)} repairs and returns the last errors`, async () => {
    const ai = new ScriptedAi([answer(REFUND_NO_GATE)]);
    const result = await compile('Refund it.', deps(ai));
    expect(ai.calls).toHaveLength(1 + MAX_REPAIRS);
    expect(result).toMatchObject({ kind: 'failed', attempts: 1 + MAX_REPAIRS });
    if (result.kind !== 'failed') throw new Error('expected failed');
    expect(result.errors.map((e) => e.code)).toEqual(['approval_required']);
  });

  it('REQ-106: maxRepairs 0 makes a single call', async () => {
    const ai = new ScriptedAi(['not json']);
    const result = await compile('x', { ...deps(ai), maxRepairs: 0 });
    expect(ai.calls).toHaveLength(1);
    expect(result.kind).toBe('failed');
  });
});

describe('the server owns identity and secrets (REQ-105)', () => {
  it('REQ-105: ids, name and webhook secret the model returns are ignored', async () => {
    const planted = {
      ...ORDER_FLOW,
      id: 'wf_support_triage',
      name: 'Hijacked',
      trigger: { type: 'webhook', secret: 'whsec_model_planted' },
    };
    const result = await compile(DESCRIPTION, deps(new ScriptedAi([answer(planted)])));
    if (result.kind !== 'workflow') throw new Error('expected a workflow');
    expect(result.definition.id).toBe(IDENTITY.id);
    expect(result.definition.name).toBe(IDENTITY.name);
    expect(result.definition.trigger).toEqual({ type: 'webhook', secret: IDENTITY.webhookSecret });
    expect(JSON.stringify(result.definition)).not.toContain('whsec_model_planted');
  });

  it('REQ-105: a secret from the description never reaches a draft, even when the model keeps copying it', async () => {
    const description =
      'On a webhook, call https://api.example.com/orders with header Authorization: Bearer abcd1234efgh5678ijkl and secret whsec_live_51HxQ.';
    expect(secretsIn(description)).toEqual(
      expect.arrayContaining(['abcd1234efgh5678ijkl', 'whsec_live_51HxQ']),
    );
    const leaky = {
      ...ORDER_FLOW,
      entry: 'call',
      nodes: [
        {
          id: 'call',
          type: 'http_request',
          params: {
            method: 'GET',
            url: 'https://api.example.com/orders',
            headers: { authorization: 'Bearer abcd1234efgh5678ijkl' },
          },
          next: null,
        },
      ],
    };
    const ai = new ScriptedAi([answer(leaky)]);
    const result = await compile(description, deps(ai));
    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') throw new Error('expected failed');
    expect(result.errors[0]?.code).toBe('secret_copied');
    // The repair message names the rule, not the secret.
    expect(ai.calls[1]?.messages[3]?.content).not.toContain('abcd1234efgh5678ijkl');
  });

  it('REQ-105: a schedule trigger keeps its cron and gets no secret; manual gets nothing', async () => {
    const scheduled = {
      ...ORDER_FLOW,
      trigger: { type: 'schedule', cron: '0 8 * * *', secret: 'x' },
    };
    const result = await compile(DESCRIPTION, deps(new ScriptedAi([answer(scheduled)])));
    if (result.kind !== 'workflow') throw new Error('expected a workflow');
    expect(result.definition.trigger).toEqual({ type: 'schedule', cron: '0 8 * * *' });
  });

  it('REQ-105: finds labelled, AWS and base64 secrets, and not plain words or URL paths', () => {
    // Built in pieces so the repo's own secret scan doesn't flag the AWS documentation examples.
    const keyId = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const aws = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/');
    expect(secretsIn(`Use ${keyId} with secret ${aws} and api_key=hunter2hunter2.`)).toEqual(
      expect.arrayContaining([keyId, aws, 'hunter2hunter2']),
    );
    expect(
      secretsIn(
        'Send a Bearer authorization header to https://api.example.com/v1/orders/recent and post the token to #support.',
      ),
    ).toEqual([]);
  });

  it('REQ-105: a vendor prefix or an explicit label counts without a digit; prose and camelCase URLs do not', () => {
    expect(
      secretsIn('Verify with whsec_liveSigningKeyAbc and password: correcthorsebatterystaple.'),
    ).toEqual(expect.arrayContaining(['whsec_liveSigningKeyAbc', 'correcthorsebatterystaple']));
    expect(
      secretsIn(
        'Call https://api.example.com/v1/customers/getOrderStatusById2024 on each webhook once the token received is checked.',
      ),
    ).toEqual([]);
  });

  it('REQ-105: a draft holding the redaction placeholder goes back for repair', async () => {
    const redacted = {
      ...ORDER_FLOW,
      entry: 'call',
      nodes: [
        {
          id: 'call',
          type: 'http_request',
          params: {
            method: 'GET',
            url: 'https://api.example.com/orders',
            headers: { authorization: '[Redacted]' },
          },
          next: null,
        },
      ],
    };
    const ai = new ScriptedAi([answer(redacted), answer(ORDER_FLOW)]);
    const result = await compile(DESCRIPTION, deps(ai));
    expect(result).toMatchObject({ kind: 'workflow', attempts: 2 });
    expect(ai.calls[1]?.messages[3]?.content).toContain('redaction_placeholder');
    // A refusal may quote the placeholder; nothing is stored from it.
    const quoted = refusal({ reason: 'Values shown as [Redacted] cannot be read back.' });
    const r = await compile('Copy the stored secret.', deps(new ScriptedAi([quoted])));
    expect(r).toMatchObject({ kind: 'refusal', attempts: 1 });
  });
});

describe('graph checks the eval scores on (REQ-101)', () => {
  it('REQ-101: approvalDominates and hasLiveBranching read the graph, loops included', async () => {
    const r = await compile(DESCRIPTION, deps(new ScriptedAi([answer(ORDER_FLOW)])));
    if (r.kind !== 'workflow') throw new Error('expected a workflow');
    expect(hasLiveBranching(r.definition)).toBe(true);
    expect(approvalDominates(r.definition, catalog)).toBe(true);
    const loop = {
      ...r.definition,
      entry: 'a',
      nodes: [
        { id: 'a', type: 'delay', params: { seconds: 1 }, next: 'b' },
        { id: 'b', type: 'order_action', params: { action: 'refund', order_id: 'o' }, next: 'a' },
      ],
    };
    expect(approvalDominates(loop, catalog)).toBe(false);
    expect(hasLiveBranching(loop)).toBe(false);
  });

  it('REQ-101, REQ-202: limits the engine does not enforce yet never reject a draft', async () => {
    const withLimits = {
      ...ORDER_FLOW,
      limits: { ...ORDER_FLOW.limits, timeout_seconds: 300, max_ai_tokens: 0 },
    };
    const ai = new ScriptedAi([answer(withLimits)]);
    const result = await compile(DESCRIPTION, deps(ai));
    expect(result).toMatchObject({ kind: 'workflow', attempts: 1 });
  });
});
