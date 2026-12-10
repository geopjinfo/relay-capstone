// @vitest-environment jsdom
import '../support/dom.js';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { json } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

/** The eyebrow of the header that holds this h1, read as text. */
function eyebrowOf(title: HTMLElement): HTMLElement {
  const header = title.closest<HTMLElement>('[data-page-header]');
  if (header === null) throw new Error('the title sits outside a page header');
  const eyebrow = header.querySelector<HTMLElement>('[data-eyebrow]');
  if (eyebrow === null) throw new Error('the header has no eyebrow');
  return eyebrow;
}

describe('page headers (REQ-302)', () => {
  it('REQ-302: the core pages open with a mono caps eyebrow above the one h1', async () => {
    const pages: [hash: string, title: string, eyebrow: RegExp][] = [
      ['#/', 'Overview', /^Last 24 hours$/],
      ['#/workflows', 'Workflows', /^All projects$/],
      ['#/runs', 'Runs', /^Every workflow$/],
      ['#/approvals', 'Approvals', /^Waiting on a decision$/],
      ['#/settings/audit', 'Audit log', /^Admin · newest first$/],
    ];
    renderSignedIn({
      hash: pages[0]?.[0] ?? '#/',
      routes: {
        'GET /audit-events': () => json(200, { events: [], next_cursor: null }),
        'GET /audit-events/verify': () =>
          json(200, { status: 'pending', checked: 0, sealed_through: null }),
      },
    });
    for (const [hash, title, eyebrow] of pages) {
      window.location.hash = hash;
      const h1 = await pageHeading(title);
      const label = eyebrowOf(h1);
      expect(label).toHaveTextContent(eyebrow);
      expect(label).toHaveClass('label-caps', 'text-fg-muted');
      // Read before the title, as it is drawn above it.
      expect(label.compareDocumentPosition(h1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    }
  });

  it('REQ-302: page actions sit in the header, after the title', async () => {
    renderSignedIn({ hash: '#/workflows' });
    const h1 = await pageHeading('Workflows');
    const header = h1.closest<HTMLElement>('[data-page-header]');
    const link = screen.getByRole('link', { name: 'New workflow' });
    expect(header).toContainElement(link);
    expect(h1.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
