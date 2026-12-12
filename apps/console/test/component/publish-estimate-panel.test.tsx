// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import type { WorkflowDefinition } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { PublishEstimate, type PublishCost } from '../../src/builder/publish-estimate-panel.js';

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
  stepCeiling?: number,
): Record<string, string | undefined> => {
  const { unmount } = render(
    <PublishEstimate
      definition={definition}
      limitsEnforced={limitsEnforced}
      {...(stepCeiling === undefined ? {} : { stepCeiling })}
    />,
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

  it("REQ-373: a server step ceiling below the workflow's cap is the cap shown, naming both", () => {
    const definition = flow([{ id: 'a', type: 'ai', params: {}, next: 'a' }], {
      max_steps: 5000,
      timeout_seconds: 300,
    });
    const rows = rowsOf(definition, false, 1000);
    expect(rows['Steps']).toBe(
      'Up to 1,000, the step cap: a loop can repeat until the run stops there.',
    );
    expect(rows['Caps']).toBe(
      '1,000 steps (the lowest ceiling of the api and its live workers; the workflow sets 5,000). Recorded, not enforced yet: 5 min to finish.',
    );
    const under = rowsOf(flow([{ id: 'a', type: 'notify', params: {}, next: null }]), false, 1000);
    expect(under['Steps']).toBe('Up to 1 (the cap is 10).');
    expect(under['Caps']).toBe('10 steps.');
  });
});

describe('publish estimate panel cost (REQ-373 part two)', () => {
  const ask = flow([
    { id: 'ask', type: 'ai', params: {}, next: 'judge' },
    { id: 'judge', type: 'ai', params: {}, next: null },
  ]);
  const costRow = (definition: WorkflowDefinition, cost?: PublishCost): string | undefined => {
    const { unmount } = render(
      <PublishEstimate
        definition={definition}
        limitsEnforced={false}
        {...(cost === undefined ? {} : { cost })}
      />,
    );
    const region = screen.getByRole('region', { name: 'The most one run can take' });
    const term = within(region)
      .queryAllByRole('term')
      .find((dt) => dt.textContent === 'AI cost');
    const text = term?.nextElementSibling?.textContent ?? undefined;
    unmount();
    return text;
  };

  it('REQ-373: without the cost ledger there is no AI cost line', () => {
    expect(costRow(ask)).toBeUndefined();
  });

  it('REQ-373: a priced workflow shows the most its AI calls can cost', () => {
    expect(costRow(ask, { kind: 'priced', price: () => 1250n })).toBe(
      "About $0.005 at most, each call at this workflow's average booked call over the last 30 days.",
    );
  });

  it('REQ-373: a loop gives the cost a pass, and an unpriced step says it adds nothing', () => {
    const loop = flow([
      { id: 'ask', type: 'ai', params: {}, next: 'more' },
      { id: 'more', type: 'ai', params: {}, next: 'again' },
      { id: 'again', type: 'condition', params: {}, on_true: 'ask', on_false: null },
    ]);
    expect(
      costRow(loop, { kind: 'priced', price: (n) => (n.id === 'ask' ? 2_000_000n : null) }),
    ).toBe(
      "About $4.00 a pass, each call at this workflow's average booked call over the last 30 days; a loop repeats it. Some AI steps have no price, so they add nothing.",
    );
  });

  it('REQ-373: no AI steps, no history, a failed read and a pending read each say so', () => {
    expect(
      costRow(flow([{ id: 'n', type: 'notify', params: {}, next: null }]), { kind: 'none' }),
    ).toBe('None.');
    expect(costRow(ask, { kind: 'none' })).toBe(
      'Unknown: no priced AI call was booked for this workflow in the last 30 days.',
    );
    expect(costRow(ask, { kind: 'failed' })).toBe("Unknown: the cost ledger couldn't be read.");
    expect(costRow(ask, { kind: 'loading' })).toBe("Reading what this workflow's AI calls cost…");
  });
});
