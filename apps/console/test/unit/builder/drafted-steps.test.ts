import { describe, expect, it } from 'vitest';
import type { TemplateSummary, WorkflowDefinition } from '@relay/contract';
import {
  draftedSteps,
  markedSteps,
  printOf,
  stableJson,
  stepPrint,
  stepsOf,
} from '../../../src/builder/drafted-steps.js';
import { nearbyTemplates, wordsOf } from '../../../src/routes/nearby-templates.js';

const definition = (nodes: WorkflowDefinition['nodes']): WorkflowDefinition => ({
  id: 'wf_x',
  name: 'X',
  trigger: { type: 'manual' },
  entry: nodes[0]?.id ?? 'a',
  limits: { max_steps: 10 },
  nodes,
});

const tell = {
  id: 'tell',
  type: 'notify',
  params: { channel: 'chat', to: '#support', message: 'New order' },
  next: null,
};

describe('AI drafted marks', () => {
  it("REQ-328: a step's fingerprint is 16 hex digits, the same whatever its key order, and changes with any edit", () => {
    const print = stepPrint(tell);
    expect(print).toMatch(/^[0-9a-f]{16}$/);
    expect(
      stepPrint({
        next: null,
        params: { message: 'New order', to: '#support', channel: 'chat' },
        type: 'notify',
        id: 'tell',
      }),
    ).toBe(print);
    expect(printOf(stableJson(tell))).toBe(print);
    expect(stepPrint({ ...tell, params: { ...tell.params, message: 'New orders' } })).not.toBe(
      print,
    );
    // FNV-1a 64 of the empty input is its offset basis.
    expect(printOf('')).toBe('cbf29ce484222325');
  });

  it('REQ-328: stored fingerprints mark only the steps that still match them', () => {
    const other = { id: 'other', type: 'delay', params: { seconds: 5 }, next: null };
    const shown = definition([tell, { ...other, params: { seconds: 60 } }]);
    expect([
      ...markedSteps(
        { tell: stepPrint(tell), other: stepPrint(other), gone: stepPrint(tell) },
        shown,
      ),
    ]).toEqual(['tell']);
  });

  it('REQ-328: a step keeps its mark while it is what the compiler wrote, whatever its key order', () => {
    const compiled = stepsOf([
      {
        next: null,
        params: { message: 'New order', to: '#support', channel: 'chat' },
        type: 'notify',
        id: 'tell',
      },
      { id: 'other', type: 'delay', params: { seconds: 5 }, next: null },
    ]);
    const shown = definition([
      tell,
      { id: 'other', type: 'delay', params: { seconds: 60 }, next: null },
      { id: 'added', type: 'delay', params: { seconds: 5 }, next: null },
    ]);
    expect([...draftedSteps(compiled, shown)]).toEqual(['tell']);
  });

  it('REQ-328: reads only steps with a string id from what the api sent', () => {
    expect([...stepsOf([tell, { type: 'x' }, null, 'y']).keys()]).toEqual(['tell']);
    expect(stepsOf({ nodes: [] }).size).toBe(0);
  });

  it('REQ-328: stable JSON drops undefined keys and keeps array order', () => {
    expect(stableJson({ b: 1, a: undefined, c: [2, 1] })).toBe('{"b":1,"c":[2,1]}');
  });
});

const template = (
  id: string,
  name: string,
  description: string,
  steps: string[],
): TemplateSummary => ({
  id,
  name,
  description,
  why: null,
  showcase: null,
  trigger_type: 'webhook',
  step_count: steps.length,
  step_types: steps,
  fields: [],
  samples: [],
});

describe('nearby templates', () => {
  const list = [
    template('wf_refund', 'Refund with approval', 'Refunds an order after a person approves', [
      'approval',
      'order_action',
    ]),
    template('wf_alert', 'Order alerts', 'Tells the team about each new order', ['notify']),
    template('wf_triage', 'Support triage', 'Sorts tickets with AI', ['ai', 'condition']),
    template('wf_blank', 'Nothing alike', 'Unrelated', ['delay']),
  ];

  it('REQ-328: ranks templates by the words they share with the description and what was missing', () => {
    const close = nearbyTemplates(
      'Refund orders over $100 once a manager approves',
      ['PDF invoices'],
      list,
    );
    expect(close.map((t) => t.id)).toEqual(['wf_refund', 'wf_alert']);
  });

  it('REQ-328: leaves out templates with nothing in common and stops at the limit', () => {
    expect(nearbyTemplates('print labels on a local printer', [], list)).toEqual([]);
    expect(nearbyTemplates('order order', [], list, 1).map((t) => t.id)).toEqual(['wf_alert']);
  });

  it('REQ-328: ignores filler words and folds plain plurals', () => {
    expect([...wordsOf('When the tickets arrive, send them to the team')]).toEqual([
      'ticket',
      'arrive',
      'send',
      'them',
      'team',
    ]);
  });
});
