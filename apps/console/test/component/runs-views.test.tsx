// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Run } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// The app preview's Runs views and Steps column (REQ-246, REQ-227, D-2360).
const failed = runOf('wf_expense_approval', { run_id: 'run_failed', status: 'failed' });
const done = runOf('wf_expense_approval', { run_id: 'run_done', status: 'succeeded' });
const row = (run: Run, steps: { total: number; succeeded: number }) => ({
  ...summaryOf(run),
  retry: null,
  steps,
});
const page = (runs: unknown[]) => json(200, { runs, next_cursor: null });
const paths = (calls: { path: string }[]) => calls.map((c) => c.path);
const views = () => screen.getByRole('group', { name: 'Views' });

describe('runs views and step progress (REQ-246, REQ-227)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T14:01:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-246: the Failed and Waiting on people views set the status filter, and All runs clears it', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /runs': () =>
          page([row(failed, { total: 2, succeeded: 1 }), row(done, { total: 2, succeeded: 2 })]),
        'GET /runs?status=failed': () => page([row(failed, { total: 2, succeeded: 1 })]),
        'GET /runs?status=waiting_approval': () => page([]),
      },
    });
    await screen.findByRole('table');
    expect(within(views()).getByRole('button', { name: 'All runs' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(within(views()).getByRole('button', { name: 'Failed' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs?status=failed');
    });
    expect(paths(calls)).toContain('/runs?status=failed');
    expect(within(views()).getByRole('button', { name: 'Failed' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(views()).getByRole('button', { name: 'All runs' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await user.click(within(views()).getByRole('button', { name: 'Waiting on people' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs?status=waiting_approval');
    });
    await user.click(within(views()).getByRole('button', { name: 'All runs' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs');
    });
    expect(await screen.findByRole('link', { name: 'run_done' })).toBeInTheDocument();
  });

  it('REQ-227: Slower than 1 min asks for finished runs over a minute in the last 24 hours', async () => {
    const user = userEvent.setup();
    const slow = '/runs?createdFrom=2026-12-07T14%3A01%3A00.000Z&minDurationMs=60000';
    const { calls } = renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /runs': () => page([row(done, { total: 2, succeeded: 2 })]),
        [`GET ${slow}`]: () => page([row(done, { total: 2, succeeded: 2 })]),
      },
    });
    await screen.findByRole('table');
    await user.click(within(views()).getByRole('button', { name: 'Slower than 1 min' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs?range=24h&slow=1');
    });
    expect(paths(calls)).toContain(slow);
    expect(within(views()).getByRole('button', { name: 'Slower than 1 min' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // Views are exclusive: Failed after the slow view drops the slow flag and keeps the range.
    await user.click(within(views()).getByRole('button', { name: 'Failed' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs?status=failed&range=24h');
    });
    await user.click(within(views()).getByRole('button', { name: 'Slower than 1 min' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs?range=24h&slow=1');
    });
    // It is a filter like the others, so Clear filters drops it.
    await user.click(await screen.findByRole('button', { name: 'Clear filters' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/runs');
    });
  });

  it('REQ-227: each production row shows how many of its steps succeeded', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /runs': () =>
          page([row(failed, { total: 3, succeeded: 2 }), row(done, { total: 2, succeeded: 2 })]),
      },
    });
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Steps' })).toBeInTheDocument();
    const failedRow = screen.getByRole('link', { name: 'run_failed' }).closest('tr');
    if (failedRow === null) throw new Error('no row');
    expect(within(failedRow).getByText('2 of 3 steps succeeded')).toBeInTheDocument();
    const doneRow = screen.getByRole('link', { name: 'run_done' }).closest('tr');
    if (doneRow === null) throw new Error('no row');
    expect(within(doneRow).getByText('2 of 2 steps succeeded')).toBeInTheDocument();
  });

  it('REQ-227: a hand-written slow link asks for the last 24 hours too', async () => {
    const slow = '/runs?createdFrom=2026-12-07T14%3A01%3A00.000Z&minDurationMs=60000';
    const { calls } = renderSignedIn({
      hash: '#/runs?slow=1',
      routes: { [`GET ${slow}`]: () => page([row(done, { total: 2, succeeded: 2 })]) },
    });
    await screen.findByRole('link', { name: 'run_done' });
    expect(paths(calls).filter((p) => p.startsWith('/runs'))).toEqual([slow]);
  });

  it('REQ-227: a production row without counts leaves its Steps cell empty', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => page([{ ...summaryOf(done), retry: null }]) },
    });
    const link = await screen.findByRole('link', { name: 'run_done' });
    const cell = link.closest('tr')?.querySelector('td[data-label="Steps"]');
    expect(cell).not.toBeNull();
    expect(cell?.textContent).toBe('');
  });

  it('REQ-227: outside production there is no Steps column, no slow view and a link’s flag is not sent', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs?slow=1',
      routes: {
        'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
        // The link's window still applies; only the duration filter is production's.
        'GET /runs?createdFrom=2026-12-07T14%3A01%3A00.000Z': () => page([summaryOf(done)]),
      },
    });
    const table = await screen.findByRole('table');
    expect(within(table).queryByRole('columnheader', { name: 'Steps' })).toBeNull();
    expect(within(views()).queryByRole('button', { name: 'Slower than 1 min' })).toBeNull();
    expect(within(views()).getByRole('button', { name: 'Failed' })).toBeInTheDocument();
    expect(paths(calls).some((p) => p.includes('minDurationMs'))).toBe(false);
  });
});
