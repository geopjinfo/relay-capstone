// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell, type NavItem } from '../../src/components/app-shell.js';
import { Hand, House, List } from '../../src/components/icons.js';
import type { Timing } from '../../src/motion/animate.js';

// Hoisted: the app shell imports the motion wrapper up front, before this file's body runs.
const { animate } = vi.hoisted(() => {
  const controls = () => ({
    stop: vi.fn(),
    then: (done: () => void) => {
      done();
    },
  });
  const animate =
    vi.fn<
      (el: Element, frames: Record<string, unknown>, timing: Timing) => ReturnType<typeof controls>
    >(controls);
  return { controls, animate };
});
vi.mock('motion/mini', () => ({ animate }));

function systemReduced(matches: boolean): void {
  window.matchMedia = vi.fn((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

// jsdom lays nothing out: each nav link sits 32 px below the one before, 100 px wide.
function layout(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const link = this.closest('a');
    const row = link === null ? 0 : [...document.querySelectorAll('nav a')].indexOf(link);
    return DOMRect.fromRect({ x: 8, y: 40 + row * 32, width: 100, height: 32 });
  });
}

beforeEach(() => {
  systemReduced(false);
  animate.mockClear();
  layout();
});
afterEach(() => {
  vi.restoreAllMocks();
  delete document.documentElement.dataset.motion;
});

const items = (current: string): NavItem[] =>
  [
    { label: 'Overview', href: '#/', icon: House },
    { label: 'Runs', href: '#/runs', icon: List },
    { label: 'Approvals', href: '#/approvals', icon: Hand },
  ].map((i) => ({ ...i, current: i.href === current }));

const shell = (current: string) => (
  <AppShell nav={items(current)} user={null}>
    <p>page</p>
  </AppShell>
);
const marks = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-nav-mark]')];
const mark = (): HTMLElement => {
  const found = marks()[0];
  if (found === undefined) throw new Error('no nav mark');
  return found;
};

describe('sliding nav mark (REQ-241, ADR-0013)', () => {
  it('REQ-241: the current section carries one mark, and moving sections slides it from the old one', () => {
    const view = render(shell('#/'));
    expect(marks()).toHaveLength(1);
    expect(marks()[0]?.closest('a')).toHaveAttribute('aria-current', 'page');
    expect(marks()[0]).toHaveAttribute('aria-hidden', 'true');
    // The first paint is not a move.
    expect(animate).not.toHaveBeenCalled();
    view.rerender(shell('#/approvals'));
    expect(screen.getByRole('link', { name: 'Approvals' })).toContainElement(mark());
    expect(animate).toHaveBeenCalledTimes(1);
    const [target, frames] = animate.mock.calls[0] ?? [];
    expect(target).toBe(marks()[0]);
    // Two rows up, by transform only (ADR-0005 rule 3).
    expect(frames).toEqual({ transform: ['translate(0px, -64px) scale(1, 1)', 'none'] });
  });

  it('REQ-348: with Motion set to Reduced the mark just moves', () => {
    document.documentElement.dataset.motion = 'reduced';
    const view = render(shell('#/'));
    view.rerender(shell('#/runs'));
    expect(screen.getByRole('link', { name: 'Runs' })).toContainElement(mark());
    expect(animate).not.toHaveBeenCalled();
  });
});
