// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '@relay/contract';
import { RunPlayback } from '../../src/graph/run-playback.js';
import { nudge } from '../../src/motion/nudge.js';

vi.mock('../../src/motion/nudge.js', () => ({ nudge: vi.fn() }));
import { axeViolations } from '../support/axe.js';
import { runOf, stepOf } from '../support/fixtures.js';

const href = (seq: number): string => `#/runs/run_1?step=${String(seq)}`;

// wf_runaway: check_order -> is_shipped -> hold -> check_order (failed on the second visit).
const STEPS = [
  stepOf({ step_seq: 1, node_id: 'check_order', type: 'http_request' }),
  stepOf({ step_seq: 2, node_id: 'is_shipped', type: 'condition', output: { result: false } }),
  stepOf({ step_seq: 3, node_id: 'hold', type: 'delay' }),
  stepOf({ step_seq: 4, node_id: 'check_order', type: 'http_request', status: 'failed' }),
];
const runWith = (steps: Run['steps']): Run => runOf('wf_runaway', { status: 'failed', steps });

function card(container: HTMLElement, id: string): HTMLElement {
  const found = container.querySelector(`[data-id="${id}"] .graph-card`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}
const toolbar = () => screen.getByRole('group', { name: 'Playback' });
const control = (name: string) => within(toolbar()).getByRole('button', { name });
const stepField = () => within(toolbar()).getByRole('spinbutton', { name: /Step/ });
const status = () => screen.getByRole('status');
const listed = () =>
  within(screen.getByRole('list', { name: 'Steps so far' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);

beforeEach(() => {
  vi.mocked(nudge).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

// One act per tick: each step's timer is set after the render the previous tick caused.
function tick(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('run playback', () => {
  it('REQ-354: Live is the default and shows the whole run with the open step current', async () => {
    const { container } = render(
      <RunPlayback run={runWith(STEPS)} selectedStep={2} stepHref={href} />,
    );
    expect(control('Live')).toHaveAttribute('aria-pressed', 'true');
    expect(status()).toHaveTextContent('Live: showing the whole run');
    await screen.findByRole('link', { name: 'Step 4, ran 2 times' });
    expect(card(container, 'check_order')).toHaveAttribute('data-status', 'failed');
    expect(listed()).toEqual([
      'Step 1: check_order, succeeded',
      'Step 2: is_shipped, succeeded',
      'Step 3: hold, succeeded',
      'Step 4: check_order, failed',
    ]);
    expect(stepField()).toHaveValue(4);
    expect(
      within(screen.getByRole('list', { name: 'Steps so far' })).getByRole('link', {
        name: 'Step 2',
      }),
    ).toHaveAttribute('aria-current', 'step');
  });

  it('REQ-354: replay at step N paints only steps 1 to N and marks step N current', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />,
    );
    await user.click(control('Previous step'));
    expect(control('Live')).toHaveAttribute('aria-pressed', 'false');
    expect(stepField()).toHaveValue(3);
    expect(status()).toHaveTextContent('Step 3 of 4: hold, delay, succeeded');
    // check_order's latest step by 3 is step 1, which succeeded; the failed visit is later.
    expect(card(container, 'check_order')).toHaveAttribute('data-status', 'succeeded');
    expect(listed()).toHaveLength(3);
    const graph = screen.getByRole('group', { name: 'Run graph' });
    expect(within(graph).getByRole('link', { name: 'Step 3' })).toHaveAttribute(
      'aria-current',
      'step',
    );

    await user.click(control('First step'));
    expect(stepField()).toHaveValue(1);
    expect(within(card(container, 'hold')).getByText('Not reached')).toBeInTheDocument();
    expect(container.querySelectorAll('.graph-edge-taken')).toHaveLength(1);
    expect(control('First step')).toHaveAttribute('aria-disabled', 'true');
    expect(control('Previous step')).toHaveAttribute('aria-disabled', 'true');
    // Unavailable, not disabled: pressing again keeps focus and the step.
    await user.click(control('Previous step'));
    expect(document.activeElement).toBe(control('Previous step'));
    expect(stepField()).toHaveValue(1);

    await user.click(control('Next step'));
    expect(stepField()).toHaveValue(2);
    expect(container.querySelectorAll('.graph-edge-taken')).toHaveLength(2);
    await user.click(control('Last step'));
    expect(stepField()).toHaveValue(4);
  });

  it('REQ-354: the step field moves to the step typed, clamped to the run', async () => {
    const user = userEvent.setup();
    render(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    await user.tripleClick(stepField());
    await user.keyboard('2');
    expect(stepField()).toHaveValue(2);
    expect(status()).toHaveTextContent('Step 2 of 4: is_shipped, condition, succeeded');
    // Clearing the field before typing doesn't snap back to the old step.
    await user.clear(stepField());
    expect(stepField()).toHaveValue(null);
    await user.keyboard('3');
    expect(stepField()).toHaveValue(3);
    await user.clear(stepField());
    await user.keyboard('99');
    expect(stepField()).toHaveValue(99);
    await user.keyboard('{Enter}');
    expect(stepField()).toHaveValue(4);
    expect(control('Next step')).toHaveAttribute('aria-disabled', 'true');
    await user.clear(stepField());
    await user.keyboard('0');
    await user.tab();
    expect(stepField()).toHaveValue(1);
  });

  it('REQ-354: Play moves a step every 700 ms, stops at the last, and speaks at most every 2 s', () => {
    vi.useFakeTimers();
    render(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    fireEvent.click(control('Play'));
    expect(stepField()).toHaveValue(1);
    expect(control('Pause')).toBeInTheDocument();
    expect(status()).toHaveTextContent('Step 1 of 4');
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(stepField()).toHaveValue(2);
    // Within the 2 s gap the line still names step 1.
    expect(status()).toHaveTextContent('Step 1 of 4');
    tick(700);
    expect(stepField()).toHaveValue(3);
    tick(700);
    expect(stepField()).toHaveValue(4);
    expect(control('Play')).toBeInTheDocument();
    // Play stopped at the last step, so the line names it straight away.
    expect(status()).toHaveTextContent('Step 4 of 4: check_order, http_request, failed');
    tick(5_000);
    expect(stepField()).toHaveValue(4);
  });

  it('REQ-354: a poll that changes the step total mid-wait keeps the play tick on time', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <RunPlayback run={runWith(STEPS.slice(0, 3))} selectedStep={null} stepHref={href} />,
    );
    fireEvent.click(control('Play'));
    expect(stepField()).toHaveValue(1);
    tick(500);
    // The poll lands 500 ms into the wait and raises the total from 3 to 4.
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    expect(stepField()).toHaveAttribute('max', '4');
    tick(200);
    expect(stepField()).toHaveValue(2);
    tick(700);
    expect(stepField()).toHaveValue(3);
    // Play carries on into the step the poll added, then stops there.
    tick(700);
    expect(stepField()).toHaveValue(4);
    expect(control('Play')).toBeInTheDocument();
  });

  it('REQ-354: Pause stops play, and Live ends replay', () => {
    vi.useFakeTimers();
    render(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    fireEvent.click(control('Play'));
    act(() => {
      vi.advanceTimersByTime(700);
    });
    fireEvent.click(control('Pause'));
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(stepField()).toHaveValue(2);
    expect(status()).toHaveTextContent('Step 2 of 4');
    fireEvent.click(control('Play'));
    fireEvent.click(control('Live'));
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(control('Live')).toHaveAttribute('aria-pressed', 'true');
    expect(stepField()).toHaveValue(4);
    expect(status()).toHaveTextContent('Live: showing the whole run');
  });

  it('REQ-354: after 2 s of play the status line catches up with the step shown', () => {
    vi.useFakeTimers();
    const many = [
      ...STEPS,
      stepOf({ step_seq: 5, node_id: 'is_shipped', type: 'condition', output: { result: false } }),
      stepOf({ step_seq: 6, node_id: 'hold', type: 'delay' }),
    ];
    render(<RunPlayback run={runWith(many)} selectedStep={null} stepHref={href} />);
    fireEvent.click(control('Play'));
    tick(700);
    tick(700);
    expect(stepField()).toHaveValue(3);
    expect(status()).toHaveTextContent('Step 1 of 6');
    tick(700);
    // 2.1 s since the line last spoke, so it names step 4 now.
    expect(stepField()).toHaveValue(4);
    expect(status()).toHaveTextContent('Step 4 of 6: check_order, http_request, failed');
  });

  it('REQ-354: Next, Previous, First and the step field each end play', () => {
    vi.useFakeTimers();
    render(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    for (const press of [
      () => {
        fireEvent.click(control('Next step'));
      },
      () => {
        fireEvent.click(control('Previous step'));
      },
      () => {
        fireEvent.click(control('First step'));
      },
      () => {
        fireEvent.change(stepField(), { target: { value: '3' } });
      },
    ]) {
      fireEvent.click(control('First step'));
      fireEvent.click(control('Play'));
      tick(700);
      expect(control('Pause')).toBeInTheDocument();
      act(press);
      expect(control('Play')).toBeInTheDocument();
      const held = Number(screen.getByRole<HTMLInputElement>('spinbutton').value);
      tick(3_000);
      expect(stepField()).toHaveValue(held);
    }
  });

  it('REQ-354: in replay the Steps so far list marks step N current, not the step in the address', async () => {
    const user = userEvent.setup();
    render(<RunPlayback run={runWith(STEPS)} selectedStep={4} stepHref={href} />);
    await user.click(control('Previous step'));
    await user.click(control('Previous step'));
    const list = screen.getByRole('list', { name: 'Steps so far' });
    expect(within(list).getByRole('link', { name: 'Step 2' })).toHaveAttribute(
      'aria-current',
      'step',
    );
    expect(within(list).getByRole('link', { name: 'Step 1' })).not.toHaveAttribute('aria-current');
  });

  it('REQ-354: a poll that adds steps during replay does not make the status line speak again', async () => {
    const user = userEvent.setup();
    const first = STEPS.slice(0, 3);
    const { rerender } = render(
      <RunPlayback run={runWith(first)} selectedStep={null} stepHref={href} />,
    );
    await user.click(control('Previous step'));
    expect(status()).toHaveTextContent('Step 2 of 3: is_shipped, condition, succeeded');
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    expect(status()).toHaveTextContent('Step 2 of 3: is_shipped, condition, succeeded');
  });

  it('REQ-354: Live keeps following the run as polls add steps', () => {
    const { rerender, container } = render(
      <RunPlayback run={runWith(STEPS.slice(0, 2))} selectedStep={null} stepHref={href} />,
    );
    expect(stepField()).toHaveValue(2);
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    expect(stepField()).toHaveValue(4);
    expect(listed()).toHaveLength(4);
    expect(card(container, 'check_order')).toHaveAttribute('data-status', 'failed');
  });

  it('REQ-354: unavailable controls look muted while staying focusable', () => {
    render(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    fireEvent.click(control('First step'));
    expect(control('First step')).not.toBeDisabled();
    expect(control('First step').className).toMatch(/\baria-disabled:text-fg-subtle\b/);
  });

  it('REQ-354: in replay new steps raise the bound and keep the position; Live follows them', () => {
    const first = STEPS.slice(0, 2);
    const { rerender } = render(
      <RunPlayback run={runWith(first)} selectedStep={null} stepHref={href} />,
    );
    fireEvent.click(control('First step'));
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    expect(stepField()).toHaveValue(1);
    expect(stepField()).toHaveAttribute('max', '4');
    fireEvent.click(control('Live'));
    expect(stepField()).toHaveValue(4);
  });

  it('REQ-354: a retried step shows its attempt on the card', async () => {
    const retried = [
      stepOf({ step_seq: 1, node_id: 'check_order', type: 'http_request', attempt: 3 }),
      ...STEPS.slice(1, 3),
    ];
    const { container } = render(
      <RunPlayback run={runWith(retried)} selectedStep={null} stepHref={href} />,
    );
    await screen.findAllByRole('link', { name: 'Step 1' });
    expect(within(card(container, 'check_order')).getByText('Attempt 3')).toBeInTheDocument();
    expect(within(card(container, 'hold')).queryByText(/^Attempt/)).toBeNull();
    expect(listed()[0]).toBe('Step 1: check_order, succeeded, attempt 3');
    expect(listed()[1]).toBe('Step 2: is_shipped, succeeded');
  });

  it('REQ-354: a waiting approval card wears the halo, and only while it waits', async () => {
    const waiting = runOf('wf_expense_approval', {
      status: 'waiting_approval',
      steps: [
        stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition', output: { result: true } }),
        stepOf({ step_seq: 2, node_id: 'finance_gate', type: 'approval', status: 'waiting' }),
      ],
    });
    const { container, rerender } = render(
      <RunPlayback run={waiting} selectedStep={null} stepHref={href} />,
    );
    await screen.findAllByRole('link', { name: 'Step 2' });
    const gate = card(container, 'finance_gate');
    expect(gate).toHaveAttribute('data-halo', 'true');
    expect(card(container, 'is_large')).not.toHaveAttribute('data-halo');
    const decided = runOf('wf_expense_approval', {
      status: 'succeeded',
      steps: [
        stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition', output: { result: true } }),
        stepOf({ step_seq: 2, node_id: 'finance_gate', type: 'approval' }),
      ],
    });
    rerender(<RunPlayback run={decided} selectedStep={null} stepHref={href} />);
    expect(card(container, 'finance_gate')).not.toHaveAttribute('data-halo');
  });

  it('REQ-354: a card nudges once as its step turns failed, not again while it stays failed', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />,
    );
    await screen.findByRole('link', { name: 'Step 4, ran 2 times' });
    // Live opens on the failed run: one nudge for check_order.
    expect(vi.mocked(nudge)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(nudge)).toHaveBeenLastCalledWith(card(container, 'check_order'));
    await user.click(control('Previous step'));
    expect(card(container, 'check_order')).toHaveAttribute('data-status', 'succeeded');
    await user.click(control('Next step'));
    expect(vi.mocked(nudge)).toHaveBeenCalledTimes(2);
    // Live again shows the same failed step: no further nudge.
    await user.click(control('Live'));
    expect(vi.mocked(nudge)).toHaveBeenCalledTimes(2);
  });

  it('REQ-354: the edge into step N is the latest, and it moves with the replay', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />,
    );
    await screen.findByRole('link', { name: 'Step 4, ran 2 times' });
    const latest = () => container.querySelectorAll('.graph-edge-latest');
    expect(latest()).toHaveLength(1);
    expect(latest()[0]).toHaveAttribute(
      'aria-label',
      expect.stringMatching(/^hold to check_order/),
    );
    // The trace's class name swaps with each step, so an edge a loop takes again replays it.
    expect(latest()[0]?.classList.contains('graph-edge-trace-a')).toBe(true);
    await user.click(control('Previous step'));
    expect(latest()[0]?.classList.contains('graph-edge-trace-b')).toBe(true);
    await user.click(control('First step'));
    expect(latest()).toHaveLength(1);
    expect(latest()[0]).toHaveAttribute(
      'aria-label',
      expect.stringMatching(/trigger to check_order/i),
    );
  });

  it('REQ-354: a control press refreshes a status line left stale by a poll, even a press that moves nothing', () => {
    const { rerender } = render(
      <RunPlayback run={runWith(STEPS.slice(0, 3))} selectedStep={null} stepHref={href} />,
    );
    fireEvent.click(control('First step'));
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    // Standing still, the line stays as it was.
    expect(status()).toHaveTextContent('Step 1 of 3');
    fireEvent.click(control('Previous step'));
    expect(stepField()).toHaveValue(1);
    expect(status()).toHaveTextContent('Step 1 of 4: check_order, http_request, succeeded');
  });

  it('REQ-354: a step total change while playing refreshes the status line', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <RunPlayback run={runWith(STEPS.slice(0, 3))} selectedStep={null} stepHref={href} />,
    );
    fireEvent.click(control('Play'));
    expect(status()).toHaveTextContent('Step 1 of 3');
    tick(200);
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />);
    expect(status()).toHaveTextContent('Step 1 of 4');
  });

  it('REQ-354: opening a step in replay moves the replay there, and Play continues from it', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />,
    );
    fireEvent.click(control('First step'));
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={3} stepHref={href} />);
    expect(stepField()).toHaveValue(3);
    expect(status()).toHaveTextContent('Step 3 of 4: hold, delay, succeeded');
    const list = screen.getByRole('list', { name: 'Steps so far' });
    expect(within(list).getByRole('link', { name: 'Step 3' })).toHaveAttribute(
      'aria-current',
      'step',
    );
    fireEvent.click(control('Play'));
    expect(stepField()).toHaveValue(3);
    tick(700);
    expect(stepField()).toHaveValue(4);
  });

  it('REQ-354: opening a step outside replay changes nothing in the playback', () => {
    const { rerender } = render(
      <RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />,
    );
    rerender(<RunPlayback run={runWith(STEPS)} selectedStep={2} stepHref={href} />);
    expect(control('Live')).toHaveAttribute('aria-pressed', 'true');
    expect(stepField()).toHaveValue(4);
    expect(status()).toHaveTextContent('Live: showing the whole run');
  });

  it('REQ-354: a run with no steps shows the graph without a playback toolbar', () => {
    render(<RunPlayback run={runWith([])} selectedStep={null} stepHref={href} />);
    expect(screen.getByRole('group', { name: 'Run graph' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Playback' })).toBeNull();
  });

  it('REQ-354: every control is at least 24 px and axe finds no violation', async () => {
    const { container } = render(
      <RunPlayback run={runWith(STEPS)} selectedStep={null} stepHref={href} />,
    );
    await screen.findByRole('link', { name: 'Step 4, ran 2 times' });
    for (const el of [...within(toolbar()).getAllByRole('button'), stepField()])
      expect(el.className).toMatch(/\bmin-h-6\b.*\bmin-w-6\b|\bmin-w-6\b.*\bmin-h-6\b/);
    expect(await axeViolations(container)).toEqual([]);
  });
});
