// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ILLUSTRATIONS, Illustration } from '../../src/components/illustration.js';
import { TeachingEmptyState } from '../../src/components/teaching-empty-state.js';
import { EMPTY_STATES, ILLUSTRATION_CAPTIONS } from '../../src/copy/copy.js';
import { axeViolations } from '../support/axe.js';

afterEach(() => {
  delete document.documentElement.dataset.view;
});

const uses = (container: HTMLElement): [string | null, string | null][] =>
  [...container.querySelectorAll('use')].map((u) => [
    u.getAttribute('href'),
    u.getAttribute('class'),
  ]);

describe('empty-state illustrations (REQ-306)', () => {
  it('REQ-306: Developer view draws the schematic file with no caption', () => {
    const { container } = render(<Illustration subject="runs" />);
    expect(uses(container)).toEqual([
      [`${ILLUSTRATIONS.developer.runs}#ink`, 'text-border-strong'],
      [`${ILLUSTRATIONS.developer.runs}#accent`, 'text-accent'],
    ]);
    expect(container.querySelector('figcaption')).toBeNull();
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    // The lines plot themselves once (ADR-0013, D-2157); global.css does the drawing.
    expect(container.querySelector('svg')).toHaveClass('illustration-draw');
    // A figure with nothing readable in it would still be announced as an empty "figure".
    expect(screen.queryByRole('figure')).toBeNull();
  });

  it('REQ-306: Simple view draws the friendlier file with its sentence-case caption', () => {
    document.documentElement.dataset.view = 'simple';
    const { container } = render(<Illustration subject="approvals" />);
    expect(uses(container).map(([href]) => href)).toEqual([
      `${ILLUSTRATIONS.simple.approvals}#ink`,
      `${ILLUSTRATIONS.simple.approvals}#accent`,
    ]);
    expect(container.querySelector('figcaption')).toHaveTextContent(
      ILLUSTRATION_CAPTIONS.approvals,
    );
    expect(screen.getByRole('figure')).toHaveTextContent(ILLUSTRATION_CAPTIONS.approvals);
    // Sentence-case sans text, never the mono or small-caps label styles.
    expect(container.querySelector('figcaption')?.className).not.toMatch(
      /mono|label-caps|uppercase/,
    );
  });

  it('REQ-306: the two sets are different files for every subject', () => {
    for (const subject of ['workflows', 'runs', 'approvals'] as const) {
      expect(ILLUSTRATIONS.simple[subject]).not.toBe(ILLUSTRATIONS.developer[subject]);
    }
  });

  it('REQ-306: nothing in the drawing moves', () => {
    const { container } = render(<Illustration subject="workflows" />);
    for (const el of container.querySelectorAll('*')) {
      expect(el.getAttribute('class') ?? '').not.toMatch(/animate|transition/);
    }
  });

  it('REQ-306: every teaching empty state shows its drawing above the concept, same text and links', async () => {
    for (const view of ['developer', 'simple'] as const) {
      document.documentElement.dataset.view = view;
      for (const copy of Object.values(EMPTY_STATES)) {
        const { unmount } = render(<TeachingEmptyState copy={copy} />);
        const empty = screen.getByRole('region', { name: copy.title });
        const art = empty.querySelector('[data-illustration]');
        expect(art).toHaveAttribute('data-illustration', `${view}/${copy.illustration}`);
        const concept = screen.getByText(copy.concept);
        expect(
          art !== null && art.compareDocumentPosition(concept) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(screen.getAllByRole('link')).toHaveLength(2);
        expect(await axeViolations(empty)).toEqual([]);
        unmount();
      }
    }
  });
});
