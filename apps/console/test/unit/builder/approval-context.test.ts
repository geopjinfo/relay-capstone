import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import {
  gatesBefore,
  missingFor,
  showIn,
  unshownAt,
  type ApprovalCatalog,
} from '../../../src/builder/approval-context.js';
import { workflowFor } from '../../support/fixtures.js';

const CATALOG: ApprovalCatalog = [
  { type: 'approval', requires_approval: false, templatable: ['message'] },
  { type: 'order_action', requires_approval: true, templatable: ['action', 'order_id'] },
  { type: 'notify', requires_approval: false, templatable: ['to', 'subject', 'message'] },
  { type: 'condition', requires_approval: false, templatable: ['left', 'right'] },
];

const triage = workflowFor('wf_support_triage').definition;
const index = (def: WorkflowDefinition, id: string): number =>
  def.nodes.findIndex((n) => n.id === id);

function nodeOf(def: WorkflowDefinition, i: number): WorkflowDefinition['nodes'][number] {
  const n = def.nodes[i];
  if (n === undefined) throw new Error(`no node ${String(i)}`);
  return n;
}

function flow(message: string, orderId = '{{trigger.body.order_id}}'): WorkflowDefinition {
  return {
    ...triage,
    entry: 'gate',
    nodes: [
      { id: 'gate', type: 'approval', params: { message }, next: 'refund' },
      {
        id: 'refund',
        type: 'order_action',
        params: { action: 'refund', order_id: orderId },
        next: null,
      },
    ],
  };
}

describe('approval context (REQ-322)', () => {
  it('REQ-322: the nearest approvals stop at the first approval on each way back', () => {
    const def: WorkflowDefinition = {
      ...triage,
      entry: 'a',
      nodes: [
        { id: 'a', type: 'approval', params: { message: 'x' }, next: 'b' },
        { id: 'b', type: 'approval', params: { message: 'y' }, next: 'c' },
        {
          id: 'c',
          type: 'condition',
          params: { left: '1', op: 'equals', right: '1' },
          on_true: 'd',
          on_false: 'e',
        },
        { id: 'e', type: 'approval', params: { message: 'z' }, next: 'd' },
        { id: 'd', type: 'order_action', params: { action: 'refund', order_id: 'o' }, next: null },
        // Never runs, so it guards nothing.
        { id: 'dead', type: 'approval', params: { message: 'w' }, next: 'd' },
      ],
    };
    expect(gatesBefore(def, index(def, 'd'))).toEqual([index(def, 'b'), index(def, 'e')]);
    expect(gatesBefore(def, index(def, 'a'))).toEqual([]);
  });

  it('REQ-322: lists what the guarded step uses that the message never shows', () => {
    expect(unshownAt(flow('Refund please'), 0, CATALOG)).toEqual([
      {
        stepId: 'refund',
        param: 'order_id',
        raw: '{{trigger.body.order_id}}',
        path: 'trigger.body.order_id',
      },
    ]);
    expect(unshownAt(flow('Refund {{ trigger.body.order_id }}?'), 0, CATALOG)).toEqual([]);
    // A literal value needs nothing shown, and the seed's gate already shows the order.
    expect(unshownAt(flow('Refund please', 'ord_1'), 0, CATALOG)).toEqual([]);
    expect(unshownAt(triage, index(triage, 'refund_gate'), CATALOG)).toEqual([]);
  });

  it('REQ-322: a value two steps use is listed once', () => {
    const def = flow('Refund please');
    const twice: WorkflowDefinition = {
      ...def,
      nodes: [
        { ...nodeOf(def, 0), next: 'refund' },
        { ...nodeOf(def, 1), next: 'again' },
        {
          id: 'again',
          type: 'order_action',
          params: { action: 'replacement', order_id: '{{trigger.body.order_id}}' },
          next: null,
        },
      ],
    };
    expect(unshownAt(twice, 0, CATALOG).map((u) => u.path)).toEqual(['trigger.body.order_id']);
  });

  it("REQ-322: a type the catalog doesn't list is never treated as sensitive", () => {
    const def = flow('Refund please');
    const odd: WorkflowDefinition = {
      ...def,
      nodes: [nodeOf(def, 0), { ...nodeOf(def, 1), type: 'mystery' }],
    };
    // Only sensitive types count; a type the catalog doesn't list isn't known to be sensitive.
    expect(unshownAt(odd, 0, CATALOG)).toEqual([]);
  });

  it('REQ-322: missingFor names, per nearest approval, the param values it never shows', () => {
    const def = flow('Refund please');
    expect(missingFor(def, 1, 'order_id', CATALOG)).toEqual([
      { gateIndex: 0, gateId: 'gate', raws: ['{{trigger.body.order_id}}'] },
    ]);
    expect(missingFor(flow('Order {{trigger.body.order_id}}'), 1, 'order_id', CATALOG)).toEqual([]);
  });

  it('REQ-322: showIn adds one labelled line per value at the end', () => {
    expect(showIn('Refund please', ['{{trigger.body.order_id}}'])).toBe(
      'Refund please\norder_id: {{trigger.body.order_id}}',
    );
    expect(showIn('', ['{{nodes.classify.output.summary}}', '{{trigger.body}}'])).toBe(
      'summary: {{nodes.classify.output.summary}}\ninput: {{trigger.body}}',
    );
    // A whole step output is named by its step, never called the input.
    expect(showIn('Check', ['{{nodes.lookup.output}}'])).toBe(
      'Check\nlookup output: {{nodes.lookup.output}}',
    );
    // Only trailing blank space goes; the author's own text stays as written.
    expect(showIn('Refund please\n', ['{{trigger.body.order_id}}'])).toBe(
      'Refund please\norder_id: {{trigger.body.order_id}}',
    );
  });
});
