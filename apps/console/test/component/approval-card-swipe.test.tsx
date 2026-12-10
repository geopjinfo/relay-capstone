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

/** A phone: a touch screen, and the system's motion preference as given. */
function phone(reduced: boolean, touch = true): void {
  window.matchMedia = vi.fn((query: string) => ({
    matches: (touch && query === '(any-pointer: coarse)') || (reduced && query.includes('reduce')),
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

const finger = { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0 };

/** A one-pointer drag from (10, 100) by dx, dy, through `via` on the way when given. */
function drag(
  dx: number,
  dy = 0,
  opts: { pointerType?: string; lift?: boolean; via?: [number, number] } = {},
): void {
  const el = surface();
  const at = { ...finger, pointerType: opts.pointerType ?? 'touch' };
  const [vx, vy] = opts.via ?? [dx / 2, dy / 2];
  fireEvent.pointerDown(el, { ...at, clientX: 10, clientY: 100 });
  fireEvent.pointerMove(el, { ...at, clientX: 10 + vx, clientY: 100 + vy });
  fireEvent.pointerMove(el, { ...at, clientX: 10 + dx, clientY: 100 + dy });
  if (opts.lift !== false) fireEvent.pointerUp(el, { ...at, clientX: 10 + dx, clientY: 100 + dy });
}

/** No swipe anywhere on the page: no layer, no hint. */
function noSwipeOffered(): void {
  expect(document.querySelector('[data-swipe-zone]')).not.toHaveTextContent(/swipe/i);
  expect(screen.queryByText(/swipe/i)).toBeNull();
}

/** The card was sprung back to its place. */
function sprungBack(): void {
  expect(animate).toHaveBeenCalledWith(
    surface(),
    { transform: [expect.stringMatching(/^translateX\(\d/), 'translateX(0)'] },
    expect.anything(),
  );
}

const bar = () => screen.getByRole('group', { name: 'Decision' });

describe('swipe right to approve on the approval card (REQ-363, D-2462)', () => {
  it('REQ-363: the card follows the finger, then a third of it past the release point', () => {
    expect(swipeOffset(-30, 100)).toBe(0);
    expect(swipeOffset(60, 100)).toBe(60);
    expect(swipeOffset(160, 100)).toBeCloseTo(120);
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
    sprungBack();
    expect(within(bar()).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it('REQ-363: a mostly vertical drag is a scroll, not a swipe', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    await openCard();
    drag(60, 200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it('REQ-363: without a touch screen there is no swipe and no hint', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    phone(false, false);
    await openCard();
    noSwipeOffered();
    drag(200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it('REQ-363: a mouse drag on a touch screen still selects text, not a swipe', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    await openCard();
    drag(200, 0, { pointerType: 'mouse' });
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });

  it('REQ-363: a drag that turns into a scroll after a sideways start puts the card back', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    await openCard();
    drag(130, 400, { via: [12, 0] });
    sprungBack();
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it('REQ-363: past the release point the layer reads Release to approve', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    await openCard();
    drag(200, 0, { lift: false });
    expect(document.querySelector('[data-swipe-zone]')).toHaveTextContent('Release to approve');
  });

  it('REQ-363: a second finger (a pinch) drops the swipe', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    await openCard();
    drag(200, 0, { lift: false });
    const layer = document.querySelector('[data-swipe-zone] > [aria-hidden]');
    if (layer === null) throw new Error('no swipe layer');
    fireEvent.pointerDown(layer, {
      ...finger,
      pointerId: 2,
      isPrimary: false,
      clientX: 60,
      clientY: 140,
    });
    fireEvent.pointerUp(surface(), { ...finger, clientX: 210, clientY: 100 });
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
    sprungBack();
    expect(surface()).toHaveClass('touch-pan-y', 'touch-pinch-zoom');
  });

  it('REQ-363: on the approve confirm the swipe is off, and Back brings it back', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    const user = userEvent.setup();
    await openCard();
    drag(200);
    await within(bar()).findByRole('button', { name: 'Confirm approve' });
    noSwipeOffered();
    await user.click(within(bar()).getByRole('button', { name: 'Back' }));
    expect(document.querySelector('[data-swipe-zone]')).toHaveTextContent('Swipe right to approve');
    drag(200);
    expect(await within(bar()).findByRole('button', { name: 'Confirm approve' })).toHaveFocus();
  });

  it('REQ-363: with the reject reason open the swipe is off', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    const user = userEvent.setup();
    await openCard();
    await user.click(within(bar()).getByRole('button', { name: /^Reject/ }));
    noSwipeOffered();
    drag(200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
  });

  it("REQ-363: with the system's reduced motion there is no swipe and no hint", async () => {
    phone(true);
    const user = userEvent.setup();
    await openCard();
    noSwipeOffered();
    drag(200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }));
    expect(within(bar()).getByRole('button', { name: 'Confirm approve' })).toHaveFocus();
  });

  it('REQ-363: with motion cut there is no swipe, and the buttons and keys still approve', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    const user = userEvent.setup();
    await openCard();
    noSwipeOffered();
    drag(200);
    expect(within(bar()).queryByRole('button', { name: 'Confirm approve' })).toBeNull();
    within(bar()).getByRole('button', { name: 'Approve' }).focus();
    await user.keyboard('{Enter}');
    expect(within(bar()).getByRole('button', { name: 'Confirm approve' })).toHaveFocus();
  });
});
