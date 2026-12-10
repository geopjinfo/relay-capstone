// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { armDistance, swipeOffset } from '../../src/motion/use-swipe-approve.js';
import { json, type Recorded } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// Hoisted: the app shell imports the motion wrapper up front, before this file's body runs.
const { animate } = vi.hoisted(() => ({
  animate: vi.fn(() => ({
    stop: vi.fn(),
    then: (done: () => void) => {
      done();
    },
  })),
}));
vi.mock('motion/mini', () => ({ animate }));

/** A phone: a coarse pointer, and the system's motion preference as given. */
function phone(reduced: boolean): void {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === '(pointer: coarse)' || (reduced && query.includes('reduce')),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  phone(false);
  animate.mockClear();
});
afterEach(() => {
  window.localStorage.removeItem('relay.appearance.motion');
  delete document.documentElement.dataset.motion;
});

const a1: Approval = {
  id: 'apr_1',
  run_id: 'run_apr_1',
  workflow_id: 'wf_expense_approval',
  node_id: 'finance_gate',
  step_seq: 2,
  message: 'Expense of $250 needs approval',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  created_at: '2026-11-30T11:00:00.000Z',
};

function routes(): Record<string, (call: Recorded) => Response> {
  return {
    'GET /approvals?status=pending&limit=50': () =>
      json(200, { approvals: [a1], next_cursor: null }),
    'GET /approvals/apr_1': () => json(200, a1),
    'GET /runs/run_apr_1?steps=summary': () =>
      json(200, {
        ...runOf('wf_expense_approval', { run_id: 'run_apr_1', status: 'waiting_approval' }),
        steps: [],
      }),
  };
}

async function openCard() {
  const view = renderSignedIn({ hash: '#/approve/apr_1', routes: routes() });
  await screen.findByRole('heading', { level: 1, name: 'Approval apr_1' });
  return view;
}

const surface = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-swipe-surface]');
  if (el === null) throw new Error('no swipe surface');
  return el;
};

/** A one-finger drag from (10, 100) by dx, dy. */
function drag(dx: number, dy = 0): void {
  const el = surface();
  const at = { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0 };
  fireEvent.pointerDown(el, { ...at, clientX: 10, clientY: 100 });
  fireEvent.pointerMove(el, { ...at, clientX: 10 + dx / 2, clientY: 100 + dy / 2 });
  fireEvent.pointerMove(el, { ...at, clientX: 10 + dx, clientY: 100 + dy });
  fireEvent.pointerUp(el, { ...at, clientX: 10 + dx, clientY: 100 + dy });
}

const bar = () => screen.getByRole('group', { name: 'Decision' });

describe('swipe right to approve on the approval card (REQ-363, D-2462)', () => {
  it('REQ-363: the card follows the finger, then a third of it past the release point', () => {
    expect(swipeOffset(-30, 100)).toBe(0);
    expect(swipeOffset(60, 100)).toBe(60);
    expect(swipeOffset(160, 100)).toBeCloseTo(121);
    expect(armDistance(390)).toBe(120);
    expect(armDistance(200)).toBe(70);
    expect(armDistance(0)).toBe(48);
  });

  it('REQ-363: a swipe past the release point opens the approve confirm and sends nothing', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    const { calls } = await openCard();
    expect(document.querySelector('[data-swipe-zone]')).toHaveTextContent('Swipe right to approve');
    drag(200);
    expect(await within(bar()).findByRole('button', { name: 'Confirm approve' })).toHaveFocus();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('REQ-363: a short swipe springs back and asks nothing', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    await openCard();
    drag(30);
    expect(within(bar()).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it('REQ-363: a mostly vertical drag is a scroll, not a swipe', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    await openCard();
    drag(60, 200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it('REQ-363: with a mouse there is no swipe, so dragging still selects text', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    window.matchMedia = vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    await openCard();
    expect(document.querySelector('[data-swipe-zone]')).not.toHaveTextContent(/swipe/i);
    drag(200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it('REQ-363: with motion cut there is no swipe, and the buttons and keys still approve', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    const user = userEvent.setup();
    await openCard();
    expect(document.querySelector('[data-swipe-zone]')).not.toHaveTextContent(/swipe/i);
    drag(200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
    within(bar()).getByRole('button', { name: 'Approve' }).focus();
    await user.keyboard('{Enter}');
    expect(within(bar()).getByRole('button', { name: 'Confirm approve' })).toHaveFocus();
  });
});
