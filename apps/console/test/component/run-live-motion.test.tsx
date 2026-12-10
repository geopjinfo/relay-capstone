// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { Run } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';
import type { Timing } from '../../src/motion/animate.js';

// Hoisted: the app shell imports the motion wrapper up front, before this file's body runs.
const { controls, animate } = vi.hoisted(() => {
  const controls = () => ({
    stop: vi.fn(),
    then: (done: () => void) => {
      done();
    },
  });
  const animate =
    vi.fn<
      (el: Element, frames: Record<string, unknown>, timing: Timing) => ReturnType<typeof controls>
    >(controls);
  return { controls, animate };
});
vi.mock('motion/mini', () => ({ animate }));
const play = vi.fn(controls);
vi.mock('motion/react-mini', () => ({
  useAnimate: () => [{ current: null, animations: [] }, play],
}));

function systemReduced(matches: boolean): void {
  window.matchMedia = vi.fn((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  systemReduced(false);
  animate.mockClear();
  play.mockClear();
});
afterEach(() => {
  window.localStorage.removeItem('relay.appearance.motion');
  delete document.documentElement.dataset.motion;
});

const first = stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' });
const second = stepOf({
  step_seq: 2,
  node_id: 'finance_gate',
  type: 'approval',
  status: 'dispatching',
  started_at: '2026-11-27T10:00:01.000Z',
  finished_at: null,
  duration_ms: null,
});

const bars = (): Element[] => [...document.querySelectorAll('[data-waterfall-bar]')];

/** A running run with one step, then a poll that brings a second step. */
async function pollNewStep(): Promise<void> {
  let run: Run = runOf('wf_expense_approval', { steps: [{ ...first, status: 'dispatching' }] });
  const { queryClient } = renderSignedIn({
    hash: '#/runs/run_1',
    routes: { 'GET /runs/run_1': () => json(200, run) },
  });
  await screen.findByRole('table', { name: 'Step timeline' });
  // The page loading is not news: no bar draws in and no chip morphs.
  expect(animate.mock.calls.some(([el]) => el.hasAttribute('data-waterfall-bar'))).toBe(false);
  run = { ...run, steps: [first, second] };
  await act(async () => {
    await queryClient.refetchQueries({ type: 'active' });
  });
  await within(screen.getByRole('table', { name: 'Step timeline' })).findByRole('rowheader', {
    name: /^Step ?2$/,
  });
}

describe('live run detail motion (REQ-352, ADR-0013)', () => {
  it('REQ-352: a step a poll brings draws its bar in from the left, and a changed step chip morphs', async () => {
    await pollNewStep();
    await waitFor(() => {
      expect(animate.mock.calls.some(([el]) => el.hasAttribute('data-waterfall-bar'))).toBe(true);
    });
    const drawn = animate.mock.calls.filter(([el]) => el.hasAttribute('data-waterfall-bar'));
    // Only the new step's bar, and only by transform (ADR-0005 rule 3).
    expect(drawn.map(([el]) => el)).toEqual([bars()[1]]);
    expect(drawn[0]?.[1]).toEqual({ transform: ['scaleX(0)', 'scaleX(1)'] });
    // Step 1 went from sending to succeeded: its chip cross-fades like the run's own chip.
    expect(play).toHaveBeenCalledWith(
      expect.anything(),
      { opacity: [0.4, 1], transform: ['scale(0.92)', 'scale(1)'] },
      expect.anything(),
    );
  });

  it('REQ-348: with Motion set to Reduced the new step is simply there', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    document.documentElement.dataset.motion = 'reduced';
    await pollNewStep();
    expect(bars()).toHaveLength(2);
    expect(animate).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });
});
