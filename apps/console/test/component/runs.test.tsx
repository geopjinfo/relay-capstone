// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Run, RunList } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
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

  it('REQ-036: the list polls the first page every 5 s and never the older pages', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    let polls = 0;
    const { calls } = renderConsole({
      hash: '#/runs',
      routes: {
        'GET /runs': () => {
          polls += 1;
          // A new run arrives on the second poll; the overlap with older pages is de-duplicated.
          return json(200, polls === 1 ? page([r1, r2], 'c1') : page([r3, r1], 'c2'));
        },
        'GET /runs?cursor=c1': () => json(200, page([r2], null)),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByRole('link', { name: 'run_old' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(await screen.findByRole('link', { name: 'run_older' })).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/runs?cursor=c1')).toHaveLength(1);
    expect(polls).toBeGreaterThanOrEqual(2);
    const ids = bodyRows().map((r) => r.querySelector('a')?.textContent);
    expect(new Set(ids).size).toBe(ids.length);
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
