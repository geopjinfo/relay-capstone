import { describe, expect, it } from 'vitest';
import type { TemplateSummary } from '@relay/contract';
import {
  NO_FILTER,
  groupTemplates,
  matchesFilter,
  stepTypesOf,
  unavailableReason,
} from '../../../src/app/templates.js';

const t = (over: Partial<TemplateSummary>): TemplateSummary => ({
  id: 'wf_x',
  name: 'X',
  description: null,
  trigger_type: 'manual',
  step_count: 1,
  step_types: ['notify'],
  fields: [],
  samples: [],
  ...over,
});

const catalog = (triggers: string[], nodes: string[]) => ({
  triggers: triggers.map((type) => ({ type })),
  nodes: nodes.map((type) => ({ type })),
});

describe('template gallery model (REQ-342)', () => {
  it('REQ-342: matches text in the name or description without case, and the trigger and step filters', () => {
    const a = t({ name: 'Refund review', description: 'Checks the POLICY' });
    expect(matchesFilter(a, NO_FILTER)).toBe(true);
    expect(matchesFilter(a, { ...NO_FILTER, q: '  policy ' })).toBe(true);
    expect(matchesFilter(a, { ...NO_FILTER, q: 'triage' })).toBe(false);
    expect(matchesFilter(a, { ...NO_FILTER, trigger: 'webhook' })).toBe(false);
    expect(matchesFilter(a, { ...NO_FILTER, uses: 'notify' })).toBe(true);
    expect(matchesFilter(a, { ...NO_FILTER, uses: 'ai' })).toBe(false);
  });

  it('REQ-342: groups by how a workflow starts, in category order, with unknown triggers last', () => {
    const groups = groupTemplates([
      t({ id: 'a', trigger_type: 'manual' }),
      t({ id: 'b', trigger_type: 'on_failure' }),
      t({ id: 'c', trigger_type: 'webhook' }),
    ]);
    expect(groups.map((g) => [g.title, g.templates.map((x) => x.id)])).toEqual([
      ['Start from a webhook', ['c']],
      ['Start by hand', ['a']],
      ['Other ways to start', ['b']],
    ]);
  });

  it('REQ-342: lists each step type once, sorted', () => {
    expect(stepTypesOf([t({ step_types: ['notify', 'ai'] }), t({ step_types: ['ai'] })])).toEqual([
      'ai',
      'notify',
    ]);
  });

  it('REQ-342: names the triggers and steps a deployment lacks, else nothing', () => {
    const full = catalog(['manual', 'webhook'], ['notify', 'ai']);
    expect(unavailableReason(t({ step_types: ['ai', 'notify'] }), full)).toBeNull();
    expect(
      unavailableReason(t({ trigger_type: 'schedule', step_types: ['send_email', 'ai'] }), full),
    ).toBe("Needs the schedule trigger, send_email steps, which this deployment doesn't have.");
  });
});
