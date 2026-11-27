// @vitest-environment jsdom
import '../support/dom.js';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Run, RunList } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

afterEach(() => {
  vi.useRealTimers();
});

const page = (runs: Run[], next: string | null): RunList => ({
  runs: runs.map(summaryOf),
  next_cursor: next,
});

const r1 = runOf('wf_expense_approval', {
  run_id: 'run_new',
  status: 'succeeded',
  created_at: '2026-11-27T10:05:00.000Z',
  finished_at: '2026-11-27T10:05:03.250Z',
});
const r2 = runOf('wf_runaway', {
  run_id: 'run_old',
  status: 'failed',
  created_at: '2026-11-27T09:00:00.000Z',
});
const r3 = runOf('wf_runaway', {
  run_id: 'run_older',
  status: 'cancelled',
  created_at: '2026-11-27T08:00:00.000Z',
});

function bodyRows(): HTMLElement[] {
  return within(screen.getByRole('table')).getAllByRole('row').slice(1);
}

describe('run history', () => {
  it('REQ-030: lists runs newest first with id, workflow, status, created and finished', async () => {
    const { calls } = renderConsole({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, page([r1, r2], null)) },
    });
    await screen.findByRole('table');
    const [first, second] = bodyRows();
    expect(within(first ?? document.body).getByRole('link', { name: 'run_new' })).toHaveAttribute(
      'href',
      '#/runs/run_new',
    );
    expect(first).toHaveTextContent('wf_expense_approval');
    expect(first).toHaveTextContent('succeeded');
    expect(second).toHaveTextContent('run_old');
    expect(second).toHaveTextContent('not yet');
    expect(calls[0]?.path).toBe('/runs');
  });

  it('REQ-081: times show local with the UTC value on hover', async () => {
    renderConsole({ hash: '#/runs', routes: { 'GET /runs': () => json(200, page([r1], null)) } });
    await screen.findByRole('table');
    const finished = within(bodyRows()[0] ?? document.body).getByTitle(
      '2026-11-27T10:05:03.250Z (UTC)',
    );
    expect(finished.tagName).toBe('TIME');
    expect(finished).toHaveAttribute('datetime', '2026-11-27T10:05:03.250Z');
    expect(finished.textContent).not.toBe('2026-11-27T10:05:03.250Z');
  });

  it('REQ-030: the workflow filter sends workflowId', async () => {
    const { calls } = renderConsole({
      hash: '#/runs?workflowId=wf_runaway',
      routes: { 'GET /runs?workflowId=wf_runaway': () => json(200, page([r2], null)) },
    });
    expect(await screen.findByRole('heading', { name: 'Runs of wf_runaway' })).toBeInTheDocument();
    await screen.findByRole('table');
    expect(bodyRows()).toHaveLength(1);
    expect(calls[0]?.path).toBe('/runs?workflowId=wf_runaway');
  });

  it('REQ-030: load more follows next_cursor and appends older runs', async () => {
    const user = userEvent.setup();
    const { calls } = renderConsole({
      hash: '#/runs',
      routes: {
        'GET /runs': () => json(200, page([r1, r2], 'c1')),
        'GET /runs?cursor=c1': () => json(200, page([r3], null)),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('link', { name: 'run_older' })).toBeInTheDocument();
    expect(bodyRows().map((r) => r.querySelector('a')?.textContent)).toEqual([
      'run_new',
      'run_old',
      'run_older',
    ]);
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(calls.map((c) => c.path)).toContain('/runs?cursor=c1');
  });

  it('REQ-036: polls the first page every 5 s and on focus, never the older pages, and loses no row', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    // A keyset api over a newest-first list, two per page; the cursor is the last row's id.
    const db = [r1, r2, r3, runOf('wf_runaway', { run_id: 'run_oldest' })];
    const pageFrom = (cursor: string | null) => {
      const start = cursor === null ? 0 : db.findIndex((r) => r.run_id === cursor) + 1;
      const rows = db.slice(start, start + 2);
      const last = rows.at(-1);
      return json(200, page(rows, start + 2 < db.length && last ? last.run_id : null));
    };
    const { calls } = renderConsole({
      hash: '#/runs',
      routes: {
        'GET /runs': () => pageFrom(null),
        'GET /runs?cursor=run_old': () => pageFrom('run_old'),
      },
    });
    const firstPolls = () => calls.filter((c) => c.path === '/runs').length;
    const settle = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
    };
    await settle();
    // fireEvent, since user-event waits on timers this test holds still.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await settle();
    expect(screen.getByRole('link', { name: 'run_older' })).toBeInTheDocument();
    expect(firstPolls()).toBe(1);

    // Two new runs push run_new and run_old off the live first page.
    db.unshift(runOf('wf_runaway', { run_id: 'run_b' }), runOf('wf_runaway', { run_id: 'run_a' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4970);
    });
    expect(firstPolls()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(firstPolls()).toBe(2);
    await settle();
    expect(bodyRows().map((r) => r.querySelector('a')?.textContent)).toEqual([
      'run_b',
      'run_a',
      'run_new',
      'run_old',
      'run_older',
      'run_oldest',
    ]);
    expect(calls.filter((c) => c.path === '/runs?cursor=run_old')).toHaveLength(1);

    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(firstPolls()).toBe(3);
    expect(calls.filter((c) => c.path === '/runs?cursor=run_old')).toHaveLength(1);
  });

  it('REQ-037: a failed list call shows the banner', async () => {
    renderConsole({
      hash: '#/runs',
      routes: { 'GET /runs': () => apiError(400, 'invalid_request', 'cursor does not decode') },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid_request');
  });

  it('REQ-030: a failed "Load more" shows the banner and keeps the button to retry', async () => {
    const user = userEvent.setup();
    let fail = true;
    renderConsole({
      hash: '#/runs',
      routes: {
        'GET /runs': () => json(200, page([r1, r2], 'c1')),
        'GET /runs?cursor=c1': () =>
          fail ? apiError(400, 'invalid_request', 'bad cursor') : json(200, page([r3], null)),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('bad cursor');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('link', { name: 'run_older' })).toBeInTheDocument();
  });

  it('REQ-049: shows loading, then a named empty state', async () => {
    renderConsole({ hash: '#/runs', routes: { 'GET /runs': () => json(200, page([], null)) } });
    expect(screen.getByRole('status')).toHaveTextContent('Loading...');
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument();
  });

  it('REQ-084: the history page has no axe violations', async () => {
    renderConsole({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, page([r1, r2], 'c1')) },
    });
    await screen.findByRole('table');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
