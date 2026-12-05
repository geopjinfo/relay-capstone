import { describe, expect, it } from 'vitest';
import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import {
  asNumber,
  branchName,
  choicesFor,
  isNumericOp,
  numericProblem,
  onlyRef,
} from '../../../src/builder/condition-model.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
// `classify` is an AI step: its choices come from its own output_schema param.
const catalog: CatalogNode[] = [
  {
    type: 'ai',
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: {},
    templatable: ['prompt'],
    output_schema: null,
    output_schema_param: 'output_schema',
    ui: null,
  },
  {
    type: 'approval',
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: {},
    templatable: [],
    output_schema: { type: 'object', properties: { approved: { type: 'boolean' } } },
    output_schema_param: null,
    ui: null,
  },
];
const withInput: WorkflowDefinition = {
  ...triage,
  usage: {
    when_to_use: 'Test.',
    input_schema: {
      type: 'object',
      properties: {
        tier: { type: 'string', enum: ['gold', 'silver', 'gold'] },
        size: { type: 'integer', enum: [1, 2, 3] },
        order: { type: 'object', properties: { status: { enum: ['open', 'shipped'] } } },
      },
    },
  },
};

describe('Condition builder model (REQ-320)', () => {
  it('REQ-320: a left side that is one field with known values offers them as choices', () => {
    expect(choicesFor(triage, catalog, '{{nodes.classify.output.category}}')).toEqual([
      'refund_request',
      'complaint',
      'question',
    ]);
    expect(choicesFor(withInput, catalog, '{{ trigger.body.tier }}')).toEqual(['gold', 'silver']);
    // The engine keeps the spaces, so " gold " never equals "gold": no choices to offer.
    expect(choicesFor(withInput, catalog, ' {{trigger.body.tier}} ')).toBeNull();
    expect(choicesFor(withInput, catalog, '{{trigger.body.size}}')).toEqual(['1', '2', '3']);
    expect(choicesFor(withInput, catalog, '{{trigger.body.order.status}}')).toEqual([
      'open',
      'shipped',
    ]);
    // A yes/no field reads as the text the engine compares.
    expect(choicesFor(triage, catalog, '{{nodes.refund_gate.output.approved}}')).toEqual([
      'true',
      'false',
    ]);
  });

  it('REQ-320: anything but exactly one known field gives no choices', () => {
    expect(choicesFor(triage, catalog, 'x {{nodes.classify.output.category}}')).toBeNull();
    expect(choicesFor(triage, catalog, '{{nodes.classify.output.summary}}')).toBeNull();
    expect(choicesFor(triage, catalog, '{{nodes.nope.output.category}}')).toBeNull();
    expect(choicesFor(triage, catalog, '{{env.secret}}')).toBeNull();
    expect(choicesFor(triage, catalog, 42)).toBeNull();
    const many = {
      ...triage,
      usage: {
        when_to_use: 'Test.',
        input_schema: {
          type: 'object',
          properties: { n: { enum: Array.from({ length: 101 }, (_, i) => i) } },
        },
      },
    };
    expect(choicesFor(many, catalog, '{{trigger.body.n}}')).toBeNull();
    expect(onlyRef('{{trigger.body.a}}{{trigger.body.b}}')).toBeNull();
  });

  it('REQ-320: a numeric comparison is warned about when a side cannot be a number', () => {
    expect(isNumericOp('greater_than')).toBe(true);
    expect(isNumericOp('equals')).toBe(false);
    expect(numericProblem(triage, catalog, 'refund_request')).toBe(
      '"refund_request" isn\'t a number',
    );
    expect(numericProblem(triage, catalog, '0x1f')).not.toBeNull();
    expect(numericProblem(triage, catalog, ' 1.5e3 ')).toBeNull();
    expect(numericProblem(triage, catalog, '{{nodes.classify.output.category}}')).toMatch(
      /none a number/,
    );
    expect(numericProblem(withInput, catalog, '{{trigger.body.size}}')).toBeNull();
    // Nothing says what an unknown field holds, so it could be a number.
    expect(numericProblem(triage, catalog, '{{trigger.body.amount_usd}}')).toBeNull();
    expect(numericProblem(triage, catalog, 'over {{trigger.body.amount_usd}}')).toBeNull();
    expect(asNumber('1e400')).toBeUndefined();
  });

  it('REQ-320: a branch name is one trimmed line of at most 60 characters', () => {
    expect(branchName('  Refund\n now ')).toBe('Refund now');
    expect(branchName('x'.repeat(80))).toHaveLength(60);
  });
});
