// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TableSkeleton } from '../../src/components/table-skeleton.js';
import { axeViolations } from '../support/axe.js';
import { renderSignedIn } from '../support/render.js';

describe('list skeletons (D-2278)', () => {
  it('REQ-242: a table skeleton shows the real column heads over pulsing rows and announces Loading once', async () => {
    const { container } = render(
      <TableSkeleton columns={['Run', 'Workflow', 'Status']} rows={4} />,
    );
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(/^Loading\.\.\.Run/);
    expect(within(status).queryByRole('table')).toBeNull();
    const table = container.querySelector('table');
    expect(table).toHaveAttribute('aria-hidden', 'true');
    expect([...container.querySelectorAll('th')].map((th) => th.textContent)).toEqual([
      'Run',
      'Workflow',
      'Status',
    ]);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(4);
    expect(container.querySelector('th:nth-child(3)')).toHaveClass('max-md:hidden');
    expect(container.querySelector('td span')).toHaveClass(
      'animate-pulse',
      'motion-cut:animate-none',
    );
    expect(await axeViolations(container)).toEqual([]);
  });

  it.each([
    ['#/runs', ['Status', 'Run', 'Workflow', 'Created', 'Duration', 'Trigger', 'Steps']],
    ['#/workflows', ['Workflow', 'Status', 'Trigger', 'Runs, 24 h', 'Success', 'p50', 'Last run']],
  ])('REQ-242: %s loads in the shape of its table', async (hash, columns) => {
    const never = new Promise<Response>(() => undefined);
    renderSignedIn({
      hash,
      routes: {
        'GET /runs': () => never,
        'GET /workflows?limit=50': () => never,
      },
    });
    const skeleton = await screen.findByText('Loading...', {
      selector: '[data-table-skeleton] span',
    });
    const box = skeleton.closest('[data-table-skeleton]');
    expect([...(box?.querySelectorAll('th') ?? [])].map((th) => th.textContent)).toEqual(columns);
  });
});
