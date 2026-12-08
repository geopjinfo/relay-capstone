import { describe, expect, it } from 'vitest';
import type { TemplateSummary } from '@relay/contract';
import {
  NO_FILTER,
  groupTemplates,
  matchesFilter,
  stepTypesOf,
  triggerOptions,
  unavailableReason,
} from '../../../src/app/templates.js';

const t = (over: Partial<TemplateSummary>): TemplateSummary => ({
  id: 'wf_x',
  name: 'X',
  description: null,
  why: null,
  trigger_type: 'manual',
  step_count: 1,
  step_types: ['notify'],
  fields: [],
  samples: [],
  showcase: null,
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

  it('REQ-345: saved workspace templates group after the showcases and before the categories, even when one is a showcase copy', () => {
    const groups = groupTemplates([
      t({ id: 'a', trigger_type: 'manual' }),
      t({ id: 'mine', trigger_type: 'webhook', source: 'workspace' }),
      t({ id: 's', showcase: { rank: 1, story: 'x' } }),
      t({ id: 'copy', source: 'workspace', showcase: { rank: 2, story: 'y' } }),
    ]);
    expect(groups.map((g) => [g.title, g.templates.map((x) => x.id), g.showcase])).toEqual([
      ['Showcases', ['s'], true],
      ['Saved in this workspace', ['mine', 'copy'], false],
      ['Start by hand', ['a'], false],
    ]);
  });

  it('REQ-342: offers only the triggers in use, known categories first and others sorted', () => {
    const list = [
      t({ trigger_type: 'on_failure' }),
      t({ trigger_type: 'manual' }),
      t({ trigger_type: 'email' }),
    ];
    expect(triggerOptions(list)).toEqual([
      { trigger: 'manual', title: 'Start by hand' },
      { trigger: 'email', title: 'Starts on email' },
      { trigger: 'on_failure', title: 'Starts on on_failure' },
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

  it('REQ-507: showcases lead in rank order and leave their categories', () => {
    const story = 'A story.';
    const groups = groupTemplates([
      t({ id: 'plain', trigger_type: 'webhook' }),
      t({ id: 'third', trigger_type: 'webhook', showcase: { rank: 3, story } }),
      t({ id: 'first', trigger_type: 'manual', showcase: { rank: 1, story } }),
    ]);
    expect(groups.map((g) => [g.title, g.showcase, g.templates.map((x) => x.id)])).toEqual([
      ['Showcases', true, ['first', 'third']],
      ['Start from a webhook', false, ['plain']],
    ]);
  });

  it('REQ-507: search also reads a showcase story', () => {
    const shown = t({ showcase: { rank: 1, story: 'Charged back once and only once.' } });
    expect(matchesFilter(shown, { ...NO_FILTER, q: 'only once' })).toBe(true);
    expect(matchesFilter(t({}), { ...NO_FILTER, q: 'only once' })).toBe(false);
  });
});
