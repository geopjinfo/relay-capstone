// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Run } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-369 part one: the runs list finds runs waiting to retry a step and says when.
const waiting = runOf('wf_runaway', { run_id: 'run_waiting', status: 'running' });
const done = runOf('wf_expense_approval', { run_id: 'run_done', status: 'succeeded' });
const RETRY = {
  node_id: 'call',
  step_seq: 2,
  failed_attempts: 2,
  max_attempts: 5,
  next_attempt_at: '2026-12-08T14:02:00.000Z',
};
const row = (run: Run, retry: typeof RETRY | null) => ({ ...summaryOf(run), retry });
const page = (runs: unknown[]) => json(200, { runs, next_cursor: null });

const filters = () => screen.getByRole('complementary', { name: 'Filters' });
const paths = (calls: { path: string }[]) => calls.map((c) => c.path);

describe('runs waiting to retry (REQ-369 part one)', () => {
  // A minute before the retry, so the row says when rather than "due now".
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T14:01:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-369: the Retries facet asks the api for retrying runs and keeps it in the URL', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /runs': () => page([row(waiting, RETRY), row(done, null)]),
        'GET /runs?retrying=true': () => page([row(waiting, RETRY)]),
      },
    });
    await screen.findByRole('table');
    const facet = await within(filters()).findByRole('group', { name: 'Retries' });
    await user.click(within(facet).getByRole('checkbox', { name: 'Has a step retrying' }));
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'run_done' })).toBeNull();
    });
    expect(window.location.hash).toBe('#/runs?retrying=1');
    expect(paths(calls)).toContain('/runs?retrying=true');
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs');
    });
    expect(await screen.findByRole('link', { name: 'run_done' })).toBeInTheDocument();
    expect(
      within(filters()).getByRole('checkbox', { name: 'Has a step retrying' }),
    ).not.toBeChecked();
  });

  it('REQ-369: a run waiting to retry says which step, which attempt comes next and when', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => page([row(waiting, RETRY), row(done, null)]) },
    });
    const link = await screen.findByRole('link', { name: 'run_waiting' });
    const waitingRow = link.closest('tr');
    if (waitingRow === null) throw new Error('no row');
    expect(waitingRow).toHaveTextContent(/Retrying call: attempt 3 of 5 at /);
    // The time is local on screen and the wire's value in dateTime (REQ-081).
    const at = waitingRow.querySelector(`time[datetime="${RETRY.next_attempt_at}"]`);
    expect(at?.textContent).toMatch(/^at \S/);
    const doneRow = screen.getByRole('link', { name: 'run_done' }).closest('tr');
    expect(doneRow).not.toHaveTextContent('Retrying');
  });

  it('REQ-369: a production link with the flag asks only for retrying runs, never the whole list first', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs?retrying=1',
      routes: {
        'GET /runs': () => page([row(waiting, RETRY), row(done, null)]),
        'GET /runs?retrying=true': () => page([row(waiting, RETRY)]),
      },
    });
    await screen.findByRole('link', { name: 'run_waiting' });
    expect(within(filters()).getByRole('checkbox', { name: 'Has a step retrying' })).toBeChecked();
    expect(paths(calls).filter((p) => p.startsWith('/runs'))).toEqual(['/runs?retrying=true']);
  });

  it('REQ-369: outside production there is no Retries facet and a link’s flag is not sent', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs?retrying=1',
      routes: {
        'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
        'GET /runs': () => page([summaryOf(done)]),
      },
    });
    await screen.findByRole('link', { name: 'run_done' });
    expect(within(filters()).queryByRole('group', { name: 'Retries' })).toBeNull();
    expect(paths(calls).some((p) => p.includes('retrying'))).toBe(false);
  });
});
