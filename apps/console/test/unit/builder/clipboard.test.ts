import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_HEADER as CONTRACT_CREDENTIAL_HEADER,
  NodeDefinition,
  REDACTED as CONTRACT_REDACTED,
  type WorkflowDefinition,
} from '@relay/contract';
import {
  CLIP_MAX_BYTES,
  CLIP_MAX_NODES,
  copySteps,
  CREDENTIAL_HEADER,
  parseClip,
  pasteSteps,
  REDACTED,
} from '../../../src/builder/clipboard.js';
import type { NodeDef } from '../../../src/builder/edits.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
const node = (def: WorkflowDefinition, id: string) => def.nodes.find((n) => n.id === id);

function clipOf(text: string | null): readonly NodeDef[] {
  if (text === null) throw new Error('nothing copied');
  const parsed = parseClip(text);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.nodes;
}

const envelope = (nodes: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ kind: 'relay.steps', version: 1, nodes, ...extra });

const shipping: WorkflowDefinition = {
  ...triage,
  nodes: triage.nodes.map((n) =>
    n.id === 'issue_refund'
      ? {
          ...n,
          params: {
            ...n.params,
            headers: { Authorization: 'Bearer live-token', 'X-Api-Key': 'k', Accept: 'json' },
          },
        }
      : n,
  ),
};

describe('builder copy and paste', () => {
  it('REQ-316: the redaction rule matches the contract', () => {
    expect(CREDENTIAL_HEADER.source).toBe(CONTRACT_CREDENTIAL_HEADER.source);
    expect(CREDENTIAL_HEADER.flags).toBe(CONTRACT_CREDENTIAL_HEADER.flags);
    expect(REDACTED).toBe(CONTRACT_REDACTED);
  });

  it('REQ-316: copy writes the selection in run order with outside links set to End', () => {
    const text = copySteps(triage, ['notify_customer', 'refund_gate', 'issue_refund', 'route']);
    expect(text).not.toBeNull();
    expect(JSON.parse(text ?? '')).toMatchObject({ kind: 'relay.steps', version: 1 });
    const nodes = clipOf(text);
    expect(nodes.map((n) => n.id)).toEqual([
      'route',
      'refund_gate',
      'issue_refund',
      'notify_customer',
    ]);
    // notify_support wasn't copied, so route's No ends.
    expect(nodes[0]).toMatchObject({ on_true: 'refund_gate', on_false: null });
    expect(copySteps(triage, ['nope'])).toBeNull();
    expect(copySteps(triage, [])).toBeNull();
  });

  it('REQ-316: copy redacts credential headers and leaves the rest', () => {
    const [copied] = clipOf(copySteps(shipping, ['issue_refund']));
    expect(copied?.params?.['headers']).toEqual({
      Authorization: '[Redacted]',
      'X-Api-Key': '[Redacted]',
      Accept: 'json',
    });
    expect(copySteps(shipping, ['issue_refund'])).not.toContain('live-token');
    // The definition shown is untouched.
    expect(node(shipping, 'issue_refund')?.params?.['headers']).toMatchObject({
      Authorization: 'Bearer live-token',
    });
  });

  it('REQ-316: paste parses strictly and pastes nothing it refuses', () => {
    const refusals: [string, RegExp][] = [
      ['not json', /doesn't hold copied steps/],
      [JSON.stringify({ kind: 'other', version: 1, nodes: [] }), /doesn't hold copied steps/],
      [envelope([{ id: 'a', type: 'notify' }], { extra: 1 }), /unknown key, extra/],
      [JSON.stringify({ kind: 'relay.steps', version: 2, nodes: [] }), /newer builder/],
      [envelope([]), /no steps/],
      [envelope([{ id: 'a', type: 'notify', when: 1 }]), /unknown key, when/],
      [envelope([{ id: '', type: 'notify' }]), /has no id/],
      [envelope([{ id: 'a' }]), /has no type/],
      [envelope([{ id: 'a', type: 'notify', params: [] }]), /params aren't an object/],
      [envelope([{ id: 'a', type: 'notify', next: 3 }]), /next isn't a step id/],
      [
        envelope([
          { id: 'a', type: 'notify' },
          { id: 'a', type: 'notify' },
        ]),
        /both a/,
      ],
      [envelope([{ id: 'a', type: 'notify', next: 'b' }]), /links to b, which wasn't copied/],
      [
        envelope(
          Array.from({ length: CLIP_MAX_NODES + 1 }, (_, i) => ({
            id: `s${String(i)}`,
            type: 'n',
          })),
        ),
        /At most 200/,
      ],
      [' '.repeat(CLIP_MAX_BYTES + 1), /more than 1 MiB/],
    ];
    for (const [text, why] of refusals) {
      const parsed = parseClip(text);
      expect(parsed.ok, text.slice(0, 60)).toBe(false);
      if (!parsed.ok) expect(parsed.message).toMatch(why);
    }
  });

  it('REQ-316: what paste accepts, the contract accepts', () => {
    const text = copySteps(
      shipping,
      shipping.nodes.map((n) => n.id),
    );
    for (const n of clipOf(text)) expect(NodeDefinition.safeParse(n).success).toBe(true);
  });

  it('REQ-316: pasted steps get fresh ids, links between them renamed, on the chosen edge', () => {
    const clip = clipOf(copySteps(triage, ['refund_gate', 'issue_refund']));
    const result = pasteSteps(triage, clip, { from: 'notify_support', port: 'next' });
    if (!result.ok) throw new Error(result.message);
    const def = result.definition;
    expect(result.ids).toEqual(['refund_gate_copy', 'issue_refund_copy']);
    expect(node(def, 'notify_support')?.next).toBe('refund_gate_copy');
    expect(node(def, 'refund_gate_copy')?.next).toBe('issue_refund_copy');
    // issue_refund's link to notify_customer left the selection, so it continues the edge: End.
    expect(node(def, 'issue_refund_copy')?.next).toBeNull();
    // The originals are untouched.
    expect(node(def, 'refund_gate')?.next).toBe('issue_refund');
  });

  it('REQ-316: every open next in the clip goes on where the edge went', () => {
    const clip = clipOf(copySteps(triage, ['route', 'refund_gate', 'notify_support']));
    const result = pasteSteps(triage, clip, { from: 'classify', port: 'next' });
    if (!result.ok) throw new Error(result.message);
    const def = result.definition;
    expect(node(def, 'classify')?.next).toBe('route_copy');
    expect(node(def, 'route_copy')).toMatchObject({
      on_true: 'refund_gate_copy',
      on_false: 'notify_support_copy',
    });
    expect(node(def, 'refund_gate_copy')?.next).toBe('route');
    expect(node(def, 'notify_support_copy')?.next).toBe('route');
  });

  it('REQ-316: pasting twice and on the trigger keeps ids unique', () => {
    const clip = clipOf(copySteps(triage, ['classify']));
    const once = pasteSteps(triage, clip, { trigger: true });
    if (!once.ok) throw new Error(once.message);
    expect(once.definition.entry).toBe('classify_copy');
    expect(node(once.definition, 'classify_copy')?.next).toBe('classify');
    const twice = pasteSteps(once.definition, clip, { trigger: true });
    if (!twice.ok) throw new Error(twice.message);
    expect(twice.ids).toEqual(['classify_copy_2']);
    const ids = twice.definition.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('REQ-316: a pasted credential header pastes empty, so no stored token can come back', () => {
    const clip = clipOf(copySteps(shipping, ['issue_refund']));
    // The copy's id is free again after an earlier copy was deleted: it still gets no token.
    const result = pasteSteps(shipping, clip, { from: 'notify_customer', port: 'next' });
    if (!result.ok) throw new Error(result.message);
    const pasted = node(result.definition, 'issue_refund_copy');
    expect(pasted?.params?.['headers']).toEqual({
      Authorization: '',
      'X-Api-Key': '',
      Accept: 'json',
    });
    expect(JSON.stringify(pasted)).not.toContain('[Redacted]');
  });

  it('REQ-316: _copy survives the id length cut', () => {
    const long = 'x'.repeat(80);
    const clip = clipOf(envelope([{ id: long, type: 'notify' }]));
    const result = pasteSteps(triage, clip, { trigger: true });
    if (!result.ok) throw new Error(result.message);
    expect(result.ids).toEqual([`${'x'.repeat(75)}_copy`]);
  });

  it('REQ-316: paste refuses params nested past 64 levels', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 65; i += 1) deep = { d: deep };
    const parsed = parseClip(envelope([{ id: 'a', type: 'notify', params: deep }]));
    expect(parsed).toMatchObject({ ok: false });
    if (!parsed.ok) expect(parsed.message).toMatch(/more than 64 levels/);
    let fine: unknown = 1;
    for (let i = 0; i < 63; i += 1) fine = { d: fine };
    expect(parseClip(envelope([{ id: 'a', type: 'notify', params: fine }])).ok).toBe(true);
  });

  it('REQ-316: a pasted condition takes where the edge went on its open Yes, as insert does', () => {
    const clip = clipOf(copySteps(triage, ['route']));
    const result = pasteSteps(triage, clip, { from: 'classify', port: 'next' });
    if (!result.ok) throw new Error(result.message);
    expect(node(result.definition, 'route_copy')).toMatchObject({
      on_true: 'route',
      on_false: null,
    });
  });

  it('REQ-316: copy leaves out a step whose id another step repeats', () => {
    const def: WorkflowDefinition = {
      ...triage,
      nodes: [...triage.nodes, { id: 'classify', type: 'notify', next: null }],
    };
    expect(copySteps(def, ['classify'])).toBeNull();
    expect(clipOf(copySteps(def, ['classify', 'route'])).map((n) => n.id)).toEqual(['route']);
  });

  it('REQ-316: paste refuses an unknown edge and an empty clip', () => {
    const clip = clipOf(copySteps(triage, ['classify']));
    expect(pasteSteps(triage, clip, { from: 'nope', port: 'next' })).toMatchObject({
      ok: false,
      reason: 'unknown_node',
    });
    expect(pasteSteps(triage, [], { trigger: true })).toMatchObject({
      ok: false,
      reason: 'bad_clipboard',
    });
  });
});
