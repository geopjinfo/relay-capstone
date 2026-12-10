// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FacetGroup } from '../../src/components/facet-group.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const verified = {
  status: 'verified',
  from: null,
  to: null,
  events_checked: 0,
  events_unsealed: 0,
  seals_checked: 0,
  seals_retired: 0,
  first_seq: null,
  last_seq: null,
  broken: null,
};

function filtersBeforeList(layout: 'bar' | 'side' = 'bar'): void {
  const filters = screen.getByRole('complementary', { name: 'Filters' });
  const search = screen.getByRole('search');
  // A bar above the list, not a side column: the search form follows it in the same column.
  expect(filters.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Only a container query may add the side column; below it the facets sit above the list.
  expect(filters.parentElement?.className.replaceAll(/@5xl:\S+/g, '')).not.toMatch(/grid-cols/);
  const groups = within(filters).getAllByRole('group');
  expect(groups.length).toBeGreaterThan(0);
  for (const g of groups) expect(g).toHaveAttribute('data-facet-layout', layout);
}

describe('facet filter bar (REQ-302)', () => {
  it('REQ-302: a bar facet keeps its legend, its counted names and its choices', async () => {
    const onChange = vi.fn();
    render(
      <main>
        <FacetGroup
          legend="Status"
          layout="bar"
          options={[
            { value: 'failed', label: 'failed', count: 3 },
            { value: 'succeeded', label: 'succeeded', count: 12 },
          ]}
          selected={[]}
          onChange={onChange}
        />
      </main>,
    );
    const group = screen.getByRole('group', { name: 'Status' });
    expect(group).toHaveAttribute('data-facet-layout', 'bar');
    await userEvent.click(within(group).getByRole('checkbox', { name: 'failed, 3' }));
    expect(onChange).toHaveBeenCalledWith(['failed']);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-302: the runs page puts its facets in a bar above the list, a column beside it from 64rem of page', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, { runs: [], next_cursor: null }) },
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    filtersBeforeList('side');
    const page = screen.getByRole('region', { name: 'Runs' });
    expect(page).toHaveClass('@container');
    expect(screen.getByRole('complementary', { name: 'Filters' }).parentElement).toHaveClass(
      '@5xl:grid-cols-[13rem_minmax(0,1fr)]',
    );
  });

  it('REQ-302: a side facet is chips in a narrow container and rows in a wide one, each status with its colour', () => {
    render(
      <main className="@container">
        <FacetGroup
          legend="Status"
          layout="side"
          options={[{ value: 'failed', label: 'failed', count: 3, swatch: 'bg-status-failed-fg' }]}
          selected={[]}
          onChange={vi.fn()}
        />
      </main>,
    );
    const option = screen.getByRole('checkbox', { name: 'failed, 3' }).closest('label');
    if (option === null) throw new Error('no label');
    expect(option).toHaveClass('@max-5xl:border', '@5xl:flex');
    const swatch = option.querySelector('[aria-hidden="true"].bg-status-failed-fg');
    expect(swatch).not.toBeNull();
  });

  it('REQ-302: the audit log puts its facets in a bar above the list', async () => {
    renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, { events: [], next_cursor: null }),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Audit log' });
    filtersBeforeList();
  });
});
