// @vitest-environment jsdom
import '../support/dom.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Run, RunList } from '@relay/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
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

const bodyRows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);
const firstRow = (): HTMLElement => {
  const row = bodyRows()[0];
  if (row === undefined) throw new Error('no rows');
  return row;
};
const runIds = () => bodyRows().map((row) => row.querySelector('a')?.textContent);
const spinner = () => document.querySelector('.status-badge svg[class*="animate-"]');

async function pollRunsList(): Promise<void> {
  const a = runOf('wf_expense_approval', { run_id: 'run_a', status: 'running' });
  const b = runOf('wf_runaway', { run_id: 'run_b', status: 'queued' });
  let runs = [a];
  const page = (): RunList => ({ runs: runs.map(summaryOf), next_cursor: null });
  const { queryClient } = renderSignedIn({
    hash: '#/runs',
    routes: { 'GET /runs': () => json(200, page()) },
  });
  await screen.findByRole('table');
  runs = [b, { ...a, status: 'succeeded' }];
  await act(async () => {
    await queryClient.refetchQueries({ type: 'active' });
  });
}

describe('live-state motion', () => {
  it('REQ-352: a poll never moves rows; new runs wait behind a pill that shows them on top', async () => {
    await pollRunsList();
    const pill = await screen.findByRole('button', { name: 'Show 1 new run' });
    expect(runIds()).toEqual(['run_a']);
    fireEvent.click(pill);
    expect(runIds()).toEqual(['run_b', 'run_a']);
    expect(screen.queryByRole('button', { name: /new run/ })).not.toBeInTheDocument();
  });

  it('REQ-352: a row whose status changed flashes its background once, and its chip morphs', async () => {
    await pollRunsList();
    await waitFor(() => {
      expect(animate).toHaveBeenCalledTimes(1);
    });
    const [target, frames, timing] = animate.mock.calls[0] ?? [];
    expect(target?.tagName).toBe('TR');
    expect(frames?.['backgroundColor']).toHaveLength(2);
    expect(timing?.duration).toBe(0.24);
    expect(play).toHaveBeenCalledWith(
      expect.anything(),
      { opacity: [0.4, 1], transform: ['scale(0.92)', 'scale(1)'] },
      { duration: 0.08, ease: [0.4, 0, 0.2, 1] },
    );
    expect(within(firstRow()).queryByText('updated')).not.toBeInTheDocument();
  });

  it('REQ-352: under reduced motion a changed row shows a static updated mark and nothing moves', async () => {
    systemReduced(true);
    await pollRunsList();
    await within(firstRow()).findByText('updated');
    expect(animate).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it('REQ-352: pausing Live stops the running indicator, and resuming starts it again', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, runOf('wf_expense_approval', { status: 'running' })),
      },
    });
    await screen.findByRole('heading', { level: 1, name: /Run/ });
    await waitFor(() => {
      expect(spinner()).not.toBeNull();
    });
    const live = screen.getByRole('button', { name: /^Live updates$/ });
    fireEvent.click(live);
    expect(spinner()).toBeNull();
    fireEvent.click(live);
    expect(spinner()).not.toBeNull();
  });

  it('REQ-352: the run summary chip morphs when the polled status changes', async () => {
    let status: Run['status'] = 'running';
    const { queryClient } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, runOf('wf_expense_approval', { status })) },
    });
    await screen.findByRole('heading', { level: 1, name: /Run/ });
    // The heading renders before the run arrives: change the status only once "running" is shown.
    await waitFor(() => {
      expect(spinner()).not.toBeNull();
    });
    expect(play).not.toHaveBeenCalled();
    status = 'succeeded';
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    await waitFor(() => {
      expect(play).toHaveBeenCalledTimes(1);
    });
  });
});
