// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import type { WorkflowDefinition } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { PublishEstimate } from '../../src/builder/publish-estimate-panel.js';

const flow = (
  nodes: WorkflowDefinition['nodes'],
  limits: WorkflowDefinition['limits'] = { max_steps: 10 },
): WorkflowDefinition => ({
  id: 'wf_t',
  name: 'T',
  trigger: { type: 'manual' },
  entry: nodes[0]?.id ?? '',
  limits,
  nodes,
});

const rowsOf = (
  definition: WorkflowDefinition,
  limitsEnforced = false,
): Record<string, string | undefined> => {
  const { unmount } = render(
    <PublishEstimate definition={definition} limitsEnforced={limitsEnforced} />,
  );
  const region = screen.getByRole('region', { name: 'The most one run can take' });
  const rows = Object.fromEntries(
    within(region)
      .getAllByRole('term')
      .map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]),
  );
  unmount();
  return rows;
};

describe('publish estimate panel (REQ-373)', () => {
  it('REQ-373: a reachable loop shows the step cap and per-pass counts with no totals', () => {
    const rows = rowsOf(
      flow([
        { id: 'think', type: 'ai', params: {}, next: 'gate' },
        { id: 'gate', type: 'approval', params: {}, next: 'rest' },
        { id: 'rest', type: 'delay', params: { seconds: 3900 }, next: 'again' },
        { id: 'again', type: 'condition', params: {}, on_true: 'think', on_false: null },
      ]),
    );
    expect(rows).toEqual({
      Steps: 'Up to 10, the step cap: a loop can repeat until the run stops there.',
      'AI calls': '1 AI step a pass, up to 2 calls each; a loop repeats them.',
      Approvals: '1 approval a pass, each waiting for a person; a loop repeats them.',
      Delays: '1 h 5 min a pass.',
      Caps: '10 steps.',
    });
  });

  it('REQ-373: with limits enforced, the timeout and AI token caps read as plain caps', () => {
    const definition = flow([{ id: 'a', type: 'notify', params: {}, next: null }], {
      max_steps: 5,
      timeout_seconds: 300,
      max_ai_tokens: 1000,
    });
    expect(rowsOf(definition, true)['Caps']).toBe('5 steps, 5 min to finish, 1,000 AI tokens.');
    expect(rowsOf(definition)['Caps']).toBe(
      '5 steps. Recorded, not enforced yet: 5 min to finish, 1,000 AI tokens.',
    );
    expect(
      rowsOf(flow([{ id: 'a', type: 'notify', params: {}, next: null }], { max_steps: 5 }))['Caps'],
    ).toBe('5 steps.');
  });

  it('REQ-373: a path longer than the cap says a run that takes it fails at the cap', () => {
    const rows = rowsOf(
      flow(
        [
          { id: 'a', type: 'notify', params: {}, next: 'b' },
          { id: 'b', type: 'notify', params: {}, next: 'c' },
          { id: 'c', type: 'notify', params: {}, next: null },
        ],
        { max_steps: 2, timeout_seconds: 90_000, max_ai_tokens: 2500 },
      ),
    );
    expect(rows['Steps']).toBe(
      'The longest path is longer than the step cap of 2, so a run that takes it fails at the cap.',
    );
    expect(rows['AI calls']).toBe('None.');
    expect(rows['Approvals']).toBe('None.');
    expect(rows['Caps']).toBe(
      '2 steps. Recorded, not enforced yet: 1 d 1 h to finish, 2,500 AI tokens.',
    );
  });

  it('REQ-373: a templated delay reads as set when the run starts, alone or after fixed delays', () => {
    const later = { id: 'later', type: 'delay', params: { seconds: '{{input.wait}}' }, next: null };
    expect(rowsOf(flow([later]))['Delays']).toBe('Some set when the run starts.');
    const both = rowsOf(
      flow([{ id: 'nap', type: 'delay', params: { seconds: 120 }, next: 'later' }, later]),
    );
    expect(both['Delays']).toBe('2 min, plus some set when the run starts.');
    expect(both['Steps']).toBe('Up to 2 (the cap is 10).');
  });
});
