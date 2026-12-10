// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, type Recorded } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';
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

beforeEach(() => {
  systemReduced(false);
  animate.mockClear();
});
afterEach(() => {
  window.localStorage.removeItem('relay.appearance.motion');
  delete document.documentElement.dataset.motion;
});

function approval(id: string, created: string): Approval {
  return {
    id,
    run_id: `run_${id}`,
    workflow_id: 'wf_expense_approval',
    node_id: 'finance_gate',
    step_seq: 2,
    message: `Expense of $250 needs approval (${id})`,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: created,
  };
}

const PENDING = '/approvals?status=pending&limit=50';

function routes() {
  let pending = [
    approval('apr_1', '2026-11-30T11:00:00.000Z'),
    approval('apr_2', '2026-11-30T11:30:00.000Z'),
  ];
  const out: Record<string, (call: Recorded) => Response> = {
    [`GET ${PENDING}`]: () => json(200, { approvals: pending, next_cursor: null }),
  };
  for (const id of ['apr_1', 'apr_2']) {
    out[`POST /approvals/${id}/approve`] = () => {
      const row = pending.find((a) => a.id === id);
      pending = pending.filter((a) => a.id !== id);
      return json(200, {
        ...row,
        status: 'approved',
        decided_by: 'usr_1',
        decided_at: '2026-11-30T12:00:00.000Z',
        run_status: 'waiting_approval',
      });
    };
    out[`GET /runs/run_${id}?steps=summary`] = () =>
      json(200, {
        ...runOf('wf_expense_approval', { run_id: `run_${id}`, status: 'waiting_approval' }),
        steps: [],
      });
  }
  return out;
}

async function approveFirst(): Promise<void> {
  const user = userEvent.setup();
  renderSignedIn({ hash: '#/approvals?approval=apr_1', routes: routes() });
  const pane = await screen.findByRole('complementary', { name: 'Approval apr_1' });
  // Opening the first approval is the page loading, not a decision: nothing slides in.
  expect(animate.mock.calls.some(([el]) => el.hasAttribute('data-approval-enter'))).toBe(false);
  await user.click(within(pane).getByRole('button', { name: 'Approve' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Approve apr_1?' });
  await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
  await screen.findByRole('complementary', { name: 'Approval apr_2' });
  await screen.findByText(/^Approved apr_1\./);
}

describe('approval decisions feel confirmed (REQ-247, ADR-0013)', () => {
  it('REQ-247: after an approve the stamp lands and the next approval slides in', async () => {
    await approveFirst();
    const stamp = document.querySelector('[data-stamp]');
    expect(stamp).not.toBeNull();
    expect(stamp?.getAttribute('aria-hidden')).toBe('true');
    await waitFor(() => {
      const targets = animate.mock.calls.map(([el]) => el);
      expect(targets).toContain(stamp);
      expect(targets.some((el) => el.hasAttribute('data-approval-enter'))).toBe(true);
    });
    const enter = animate.mock.calls.find(([el]) => el.hasAttribute('data-approval-enter'));
    // Movement only: transform and opacity (ADR-0005 rule 3, ADR-0013).
    expect(Object.keys(enter?.[1] ?? {}).sort()).toEqual(['opacity', 'transform']);
  });

  it('REQ-348: with Motion set to Reduced the stamp shows still and nothing slides', async () => {
    // Settings > Appearance > Motion: Reduced, with the system asking for full motion.
    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    document.documentElement.dataset.motion = 'reduced';
    await approveFirst();
    expect(document.querySelector('[data-stamp]')).not.toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });
});
