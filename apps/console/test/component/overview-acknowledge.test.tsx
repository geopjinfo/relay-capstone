// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApprovalPage, RunList } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const OPEN = '/runs?status=failed%2Ccancelled&unacknowledged=true';
const PENDING = '/approvals?status=pending&limit=50';
const none: ApprovalPage = { approvals: [], next_cursor: null };

const ended = (id: string, status: 'failed' | 'cancelled', createdAt: string) =>
  summaryOf(
    runOf('wf_expense_approval', {
      run_id: id,
      status,
      created_at: createdAt,
      ...(status === 'failed' ? { error: { code: 'step_failed', message: 'HTTP 502' } } : {}),
    }),
  );

// A run from a month ago: production lists it whatever the range.
const OLD = ended('run_old', 'failed', '2026-10-01T09:00:00.000Z');
const NEW = ended('run_new', 'cancelled', '2026-12-08T07:00:00.000Z');

/** The api's attention list, which drops a run once its acknowledgement answered 200. */
function world(over: Record<string, Responder> = {}) {
  const open = new Set([NEW.run_id, OLD.run_id]);
  const routes: Record<string, Responder> = {
    'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
    [`GET ${PENDING}`]: () => json(200, none),
    'GET /runs': () => json(200, { runs: [], next_cursor: null } satisfies RunList),
    [`GET ${OPEN}`]: () =>
      json(200, {
        runs: [NEW, OLD].filter((r) => open.has(r.run_id)),
        next_cursor: null,
      } satisfies RunList),
    'POST /runs/run_new/acknowledge': () => {
      open.delete('run_new');
      return json(200, { run_id: 'run_new', acknowledged_at: '2026-12-08T08:00:00.000Z' });
    },
    'POST /runs/run_old/acknowledge': () => {
      open.delete('run_old');
      return json(200, { run_id: 'run_old', acknowledged_at: '2026-12-08T08:00:01.000Z' });
    },
    ...over,
  };
  return routes;
}

const section = () => screen.findByRole('region', { name: 'Needs attention' });
const button = (id: string) =>
  screen.findByRole('button', { name: new RegExp(`^Acknowledge\\s?.*run ${id}$`) });
const paths = (calls: Recorded[]) => calls.map((c) => `${c.method} ${c.path}`);
const announcer = (): HTMLElement => {
  const region = document.querySelector<HTMLElement>('p[aria-live="polite"][aria-atomic="true"]');
  if (region === null) throw new Error('no announcer');
  return region;
};

describe('overview attention acknowledgement (REQ-372)', () => {
  it('REQ-372: production lists every failed or cancelled run nobody acknowledged, whatever the range', async () => {
    const { calls } = renderSignedIn({ hash: '#/?range=24h', routes: world() });
    const list = await section();
    await button('run_old');
    const runLinks = within(list)
      .getAllByRole('link')
      .map((l) => l.getAttribute('href'));
    expect(runLinks).toEqual([
      '#/runs/run_new',
      '#/runs/run_old',
      expect.stringContaining('#/runs?'),
    ]);
    expect(
      within(list).getByText('Failed or cancelled, not yet acknowledged, newest first'),
    ).toBeDefined();
    expect(paths(calls)).toContain(`GET ${OPEN}`);
    expect(paths(calls).some((p) => p.includes('createdFrom'))).toBe(false);
  });

  it('REQ-372: Acknowledge takes the run off the list, says so, and moves focus to the next run', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({ hash: '', routes: world() });
    await user.click(await button('run_new'));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /run run_new$/ })).toBeNull();
    });
    const list = await section();
    expect(
      within(list)
        .getAllByRole('link')
        .map((l) => l.getAttribute('href')),
    ).not.toContain('#/runs/run_new');
    expect(paths(calls).filter((p) => p.startsWith('POST'))).toEqual([
      'POST /runs/run_new/acknowledge',
    ]);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /run run_old$/ }));
    });
    expect(announcer().textContent).toContain('Acknowledged');
    expect(announcer().textContent).toContain('run_new');
  });

  it('REQ-372: acknowledging the last run says nothing needs attention and focuses the title', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '', routes: world() });
    await user.click(await button('run_new'));
    await user.click(await button('run_old'));
    const list = await section();
    expect(
      await within(list).findByText(/every failed or cancelled run has been acknowledged/),
    ).toBeDefined();
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(list).getByRole('heading', { name: 'Needs attention' }),
      );
    });
  });

  it('REQ-372: a refused acknowledgement shows its error and keeps the run listed', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '',
      routes: world({
        'POST /runs/run_new/acknowledge': () =>
          apiError(403, 'forbidden', 'You cannot acknowledge runs'),
      }),
    });
    await user.click(await button('run_new'));
    const list = await section();
    expect(await within(list).findByText('You cannot acknowledge runs')).toBeDefined();
    expect(await button('run_new')).toBeDefined();
  });

  it('REQ-372: the graded profile keeps the range list with no Acknowledge button', async () => {
    const { calls } = renderSignedIn({
      hash: '',
      routes: world({
        'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
      }),
    });
    const list = await section();
    await waitFor(() => {
      expect(
        paths(calls).some((p) => p.startsWith('GET /runs?status=failed%2Ccancelled&createdFrom=')),
      ).toBe(true);
    });
    expect(within(list).queryByRole('button', { name: /^Acknowledge/ })).toBeNull();
    expect(paths(calls)).not.toContain(`GET ${OPEN}`);
  });

  it('REQ-372: the attention list with Acknowledge buttons has no axe violations', async () => {
    renderSignedIn({ hash: '', routes: world() });
    await button('run_old');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
