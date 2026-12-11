// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, within } from '@testing-library/react';
import type { Run, RunList } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, summaryFor, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const run = (i: number): Run =>
  runOf('wf_expense_approval', { run_id: `run_${String(i)}`, status: 'succeeded' });
const rowsOf = (): HTMLElement[] => within(screen.getByRole('table')).getAllByRole('row').slice(1);
const entering = (): number => rowsOf().filter((r) => r.classList.contains('row-enter')).length;

describe('list entrance (REQ-352, ADR-0013)', () => {
  it('REQ-352: the runs list staggers its first 16 rows in on first load, and a later read never replays it', async () => {
    let runs = Array.from({ length: 20 }, (_, i) => run(i));
    const page = (): RunList => ({ runs: runs.map(summaryOf), next_cursor: null });
    const { queryClient } = renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, page()) },
    });
    await screen.findByRole('table');
    expect(rowsOf()).toHaveLength(20);
    expect(entering()).toBe(16);
    expect(rowsOf()[16]).not.toHaveClass('row-enter');
    // A poll that changes a status leaves the entrance as it was: nothing new staggers.
    runs = runs.map((r, i) => (i === 3 ? { ...r, status: 'failed' } : r));
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    expect(entering()).toBe(16);
  });

  it('REQ-352: the workflows list staggers on first load too', async () => {
    const workflows = ['wf_expense_approval', 'wf_runaway', 'wf_slow_fulfillment'].map(summaryFor);
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        'GET /workflows?limit=50': () => json(200, { workflows, next_cursor: null }),
        'GET /stats/workflows?hourly=true': () =>
          json(200, { from: '2026-11-28T10:00:00Z', to: '2026-11-29T10:00:00Z', workflows: [] }),
      },
    });
    await screen.findByRole('table');
    expect(rowsOf()).toHaveLength(3);
    expect(entering()).toBe(3);
  });
});
