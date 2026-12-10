// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RunList } from '@relay/contract';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const a = runOf('wf_expense_approval', { run_id: 'run_a', status: 'running' });
const b = runOf('wf_runaway', { run_id: 'run_b', status: 'queued' });
const c = runOf('wf_runaway', { run_id: 'run_c', status: 'queued' });

const row = (id: string): HTMLElement => {
  const link = screen.getByRole('link', { name: new RegExp(id) });
  const tr = link.closest('tr');
  if (tr === null) throw new Error(`no row for ${id}`);
  return tr;
};

describe('runs list arrivals', () => {
  it('REQ-352: runs shown by "Show new runs" tint once as they land; rows already there do not', async () => {
    const user = userEvent.setup();
    let runs = [a];
    const page = (): RunList => ({ runs: runs.map(summaryOf), next_cursor: null });
    const { queryClient } = renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, page()) },
    });
    await screen.findByRole('table');
    runs = [c, b, a];
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    // Held while the list is being read, so nothing moves under the cursor.
    expect(screen.queryByRole('link', { name: /run_b/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Show 2 new runs' }));
    await waitFor(() => {
      expect(row('run_b')).toHaveClass('row-arrive');
    });
    expect(row('run_c')).toHaveClass('row-arrive');
    expect(row('run_a')).not.toHaveClass('row-arrive');
    // The static mark for cut motion is there but hidden unless motion is cut.
    expect(within(row('run_b')).getByText('new')).toHaveClass('hidden', 'motion-cut:inline');
    expect(within(row('run_a')).queryByText('new')).toBeNull();
  });

  it('REQ-352: the arrival tint lasts about a second and is cut with motion', () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../src/styles/global.css'),
      'utf8',
    );
    expect(css).toMatch(
      /\.row-arrive \{\s*animation: row-arrive calc\(var\(--dur-watch\) \* 4\) var\(--ease\) 1 both;\s*@variant motion-cut \{\s*animation: none;/,
    );
    expect(css).toMatch(
      /@keyframes row-arrive \{\s*from \{\s*background-color: var\(--status-running-bg\);/,
    );
  });
});
