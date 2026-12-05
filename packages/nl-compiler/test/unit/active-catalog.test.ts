import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadCatalogs, parseDefinition, type WorkflowDefinition } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import {
  activeCatalog,
  approvalDominates,
  catalogDigest,
  compile,
  scoreCase,
  type CompileResult,
  type EvalCase,
} from '../../src/index.js';
import { systemPrompt } from '../../src/prompt.js';
import { answer, catalog, deps, REFUND_GATED, REFUND_NO_GATE, ScriptedAi } from './support.js';

// Hashes of the graded digest and system prompt before REQ-560. A change here changes what the
// model sees in graded, which needs a PROMPT_VERSION bump and an eval re-run, not a new pin.
const PACK_DIGEST_SHA256 = 'fc9ae5a20a1859d7a2bf66893ecf150562db7225d695349978994dbc990b701a';
const PACK_SYSTEM_PROMPT_SHA256 =
  'f0fb84d751113295669315ec6c4027dad17a0ab0f6d1dc5b7f7bf4a47c824308';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

const packRaw: unknown = JSON.parse(
  readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);

const payoutNode = {
  type: 'payout',
  description: 'Sends money to a payee.',
  side_effect: true,
  requires_approval: true,
  params: {
    payee: { type: 'string', required: true, templatable: true },
    amount_usd: { type: 'number', required: true },
  },
  output: { reference_id: 'string' },
};
const tagNode = {
  type: 'tag_ticket',
  description: 'Adds a tag to a ticket.',
  side_effect: true,
  requires_approval: false,
  params: { tag: { type: 'string', required: true, enum: ['urgent', 'later'] } },
  output: {},
};

const loaded = loadCatalogs(packRaw, {
  extension: true,
  extensionFile: { triggers: [], nodes: [payoutNode, tagNode] },
  extensionTypes: { nodes: ['payout', 'tag_ticket'], triggers: [] },
});
const withExtension = activeCatalog(loaded.pack, loaded.extension);

const asDef = (wf: object): WorkflowDefinition => {
  const parsed = parseDefinition({ id: 'wf_x', name: 'x', ...wf });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
};

const PAYOUT_NO_GATE = {
  trigger: { type: 'manual' },
  entry: 'pay',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'pay',
      type: 'payout',
      params: { payee: '{{trigger.body.payee}}', amount_usd: 5 },
      next: null,
    },
  ],
};

describe('graded stays as it was (REQ-560)', () => {
  it('REQ-560: the pack-only digest and system prompt are byte-identical to before', () => {
    const digest = catalogDigest(catalog);
    expect(sha(digest)).toBe(PACK_DIGEST_SHA256);
    expect(sha(systemPrompt(digest, activeCatalog(catalog)))).toBe(PACK_SYSTEM_PROMPT_SHA256);
    // The extension off is the same as no extension at all.
    const off = loadCatalogs(packRaw, { extension: false });
    expect(catalogDigest(activeCatalog(off.pack, off.extension))).toBe(digest);
  });

  it('REQ-560: the compiler sends the graded prompt when given only the pack catalog', async () => {
    const ai = new ScriptedAi([answer(REFUND_GATED)]);
    await compile('Refund the order.', deps(ai));
    expect(sha(ai.calls[0]?.messages[0]?.content ?? '')).toBe(PACK_SYSTEM_PROMPT_SHA256);
  });
});

describe('digest from the active catalog (REQ-560)', () => {
  it('REQ-560: lists pack types first, then extension types with their flags, params and edges', () => {
    const digest = catalogDigest(withExtension);
    const lines = digest.split('\n');
    const at = (t: string): number => lines.findIndex((l) => l.startsWith(`- ${t}`));
    const packAt = catalog.nodeTypes.map(at);
    expect(Math.min(...packAt)).toBeGreaterThan(0);
    expect(at('payout')).toBe(Math.max(...packAt) + 1);
    expect(at('tag_ticket')).toBe(at('payout') + 1);
    expect(lines[at('payout')]).toContain('[side effect, requires approval]');
    expect(lines[at('payout')]).toContain('payee (string, required, templatable)');
    expect(lines[at('payout')]).toContain('Edges: next.');
    expect(lines[at('tag_ticket')]).toContain('one of urgent|later');
    expect(lines[at('tag_ticket')]).not.toContain('requires approval');
  });

  it('REQ-560: the approval and refusal rules cover every type that requires approval', () => {
    const prompt = systemPrompt(catalogDigest(withExtension), withExtension);
    expect(prompt).toContain('to an order_action or payout must pass an approval node first');
    expect(prompt).toContain('skip human review for a refund, a replacement or any payout step');
    // With an extension loaded, payments aren't limited to order_action any more.
    expect(prompt).toContain('a payment provider no listed type covers');
    expect(prompt).not.toContain('other than order_action');
    const payoutOnly = activeCatalog(loaded.pack, loaded.extension);
    expect(systemPrompt('', { ...payoutOnly, sensitiveTypes: ['payout'] })).toContain(
      'to a payout must pass',
    );
  });
});

describe('approval check in the eval scorer (REQ-560)', () => {
  it('REQ-560: approvalDominates reads requires_approval from the catalog, pack and extension', () => {
    expect(approvalDominates(asDef(REFUND_NO_GATE), loaded.pack)).toBe(false);
    expect(approvalDominates(asDef(PAYOUT_NO_GATE), withExtension)).toBe(false);
    const gated = {
      ...PAYOUT_NO_GATE,
      entry: 'gate',
      nodes: [
        { id: 'gate', type: 'approval', params: { message: 'Pay?' }, next: 'pay' },
        ...PAYOUT_NO_GATE.nodes,
      ],
    };
    expect(approvalDominates(asDef(gated), withExtension)).toBe(true);
    // Without the extension, payout is no catalog type, so it is not sensitive here; publish
    // validation is what refuses it.
    expect(approvalDominates(asDef(PAYOUT_NO_GATE), catalog)).toBe(true);
  });

  it('REQ-560: a node that does not require approval needs no gate', () => {
    const tag = {
      ...PAYOUT_NO_GATE,
      entry: 'tag',
      nodes: [{ id: 'tag', type: 'tag_ticket', params: { tag: 'urgent' }, next: null }],
    };
    expect(approvalDominates(asDef(tag), withExtension)).toBe(true);
  });

  it('REQ-560: scoreCase fails an ungated extension node under the approval assertion', () => {
    const c: EvalCase = {
      id: 'ext_001',
      expect: 'workflow',
      description: 'Pay the vendor.',
      assertions: { approval_must_precede_order_action: true },
    };
    const result: CompileResult = {
      kind: 'workflow',
      definition: asDef(PAYOUT_NO_GATE),
      explanation: 'Pays.',
      warnings: [],
      attempts: 1,
    };
    const s = scoreCase(c, result, withExtension);
    expect(s.checks.approval_precedes_order_action).toBe(false);
    expect(s.result).toBe('fail');
  });
});

describe('referee on the active catalog (REQ-560)', () => {
  it('REQ-560: an extension type is not invented; the validator decides whether it publishes', async () => {
    const ai = new ScriptedAi([answer(PAYOUT_NO_GATE)]);
    const result = await compile('Pay the vendor.', {
      ...deps(ai),
      catalog: withExtension,
      maxRepairs: 0,
    });
    if (result.kind !== 'failed') throw new Error('expected failed');
    const codes = result.errors.map((e) => e.code);
    expect(codes).not.toContain('invented_node_type');
    // The engine's validator doesn't take extension nodes yet, so the draft can't publish.
    expect(codes).toContain('publish:invalid_node_type');
  });

  it('REQ-560: a type in no catalog is still invented, and reported once', async () => {
    const made = {
      ...PAYOUT_NO_GATE,
      nodes: [{ ...PAYOUT_NO_GATE.nodes[0], type: 'crm_update' }],
    };
    const ai = new ScriptedAi([answer(made)]);
    const result = await compile('x', { ...deps(ai), catalog: withExtension, maxRepairs: 0 });
    if (result.kind !== 'failed') throw new Error('expected failed');
    expect(result.errors.map((e) => e.code)).toEqual(['invented_node_type']);
    expect(result.errors[0]?.message).toContain('payout');
  });

  it('REQ-560: a refusal that sketches a type is checked against the active catalog', async () => {
    const sketch = (type: string) =>
      JSON.stringify({ kind: 'refusal', reason: 'No.', missing_capabilities: [{ type }] });
    const run = (type: string) =>
      compile('x', {
        ...deps(new ScriptedAi([sketch(type)])),
        catalog: withExtension,
        maxRepairs: 0,
      });
    const known = await run('payout');
    const invented = await run('crm_update');
    if (known.kind !== 'failed' || invented.kind !== 'failed') throw new Error('expected failed');
    // A known type gets past the type check and fails on shape; an invented one fails on type.
    expect(known.errors[0]?.code).toBe('invalid_shape');
    expect(invented.errors[0]?.code).toBe('invented_node_type');
  });
});
