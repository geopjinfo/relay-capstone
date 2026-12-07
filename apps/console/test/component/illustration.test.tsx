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

  it('REQ-306: a teaching empty state shows its drawing and keeps the same text and links', async () => {
    for (const view of ['developer', 'simple'] as const) {
      document.documentElement.dataset.view = view;
      const { unmount } = render(<TeachingEmptyState copy={EMPTY_STATES.pendingApprovals} />);
      const empty = screen.getByRole('region', { name: 'No pending approvals' });
      expect(empty.querySelector('[data-illustration]')).toHaveAttribute(
        'data-illustration',
        `${view}/approvals`,
      );
      expect(screen.getAllByRole('link')).toHaveLength(2);
      expect(await axeViolations(empty)).toEqual([]);
      unmount();
    }
  });
});
