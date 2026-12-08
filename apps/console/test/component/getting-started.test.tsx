// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, ApprovalPage, RunList } from '@relay/contract';
import { beforeEach, describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const APPROVED = '/approvals?status=approved&limit=50';
const REJECTED = '/approvals?status=rejected&limit=50';
const page = (list: Approval[]): ApprovalPage => ({ approvals: list, next_cursor: null });
const noRuns: RunList = { runs: [], next_cursor: null };
const decided: Approval = {
  id: 'apr_1',
  run_id: 'run_1',
  workflow_id: 'wf_expense_approval',
  node_id: 'finance_gate',
  step_seq: 2,
  message: 'Expense needs approval',
  status: 'approved',
  decided_by: 'finance@example.com',
  decided_at: '2026-11-27T10:01:00.000Z',
  created_at: '2026-11-27T10:00:00.000Z',
};

function routes(over: { runs?: RunList; approved?: Approval[] } = {}): Record<string, Responder> {
  return {
    'GET /runs': () => json(200, over.runs ?? noRuns),
    [`GET ${APPROVED}`]: () => json(200, page(over.approved ?? [])),
    [`GET ${REJECTED}`]: () => json(200, page([])),
  };
}

const panel = () => screen.findByRole('region', { name: 'Getting started' });
async function itemStates(): Promise<string[]> {
  const region = await panel();
  return within(region)
    .getAllByRole('listitem')
    .map((li) => li.textContent);
}

beforeEach(() => {
  window.localStorage.clear();
});

describe('getting started (REQ-365)', () => {
  it('REQ-365: a new session sees four items on the overview, none done', async () => {
    renderSignedIn({ hash: '#/', routes: routes() });
    const region = await panel();
    await waitFor(() => {
      expect(within(region).getByText(/0 of 4 done/)).toBeInTheDocument();
    });
    await waitFor(async () => {
      expect((await itemStates()).every((t) => t.includes('To do:'))).toBe(true);
    });
    expect(
      within(region).getByRole('link', { name: 'Open a workflow in the builder' }),
    ).toHaveAttribute('href', '#/workflows');
    expect(within(region).getByRole('link', { name: 'Start a run' })).toBeInTheDocument();
    expect(within(region).getByRole('link', { name: 'Approve or reject a step' })).toHaveAttribute(
      'href',
      '#/approvals',
    );
    expect(within(region).getByRole('link', { name: 'Watch a sample run' })).toHaveAttribute(
      'href',
      '#/getting-started/sample-run',
    );
  });

  it('REQ-365: items check themselves off from real usage', async () => {
    window.localStorage.setItem('relay.gettingStarted.builderOpened', 'true');
    renderSignedIn({
      hash: '#/',
      routes: routes({
        runs: { runs: [summaryOf(runOf('wf_expense_approval'))], next_cursor: null },
        approved: [decided],
      }),
    });
    const region = await panel();
    await waitFor(() => {
      expect(within(region).getByText(/3 of 4 done/)).toBeInTheDocument();
    });
    const states = await itemStates();
    expect(states[0]).toMatch(/Done: Open a workflow in the builder/);
    expect(states[1]).toMatch(/Done: Start a run/);
    expect(states[2]).toMatch(/Done: Approve or reject a step/);
    expect(states[3]).toMatch(/To do: Watch a sample run/);
  });

  it('REQ-365: opening the builder ticks its item', async () => {
    renderSignedIn({ hash: '#/workflows/wf_expense_approval/builder', routes: routes() });
    await waitFor(() => {
      expect(window.localStorage.getItem('relay.gettingStarted.builderOpened')).toBe('true');
    });
  });

  it('REQ-365: the sample run plays a recording and makes no api call to do it', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({ hash: '#/getting-started/sample-run', routes: routes() });
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Sample run' }),
    ).toBeInTheDocument();
    const toolbar = await screen.findByRole('toolbar', { name: 'Playback' });
    await user.click(within(toolbar).getByRole('button', { name: 'First step' }));
    expect(within(toolbar).getByRole('spinbutton', { name: /Step/ })).toHaveValue(1);
    expect(document.title).toBe('Sample run · Relay');
    expect(window.localStorage.getItem('relay.gettingStarted.sampleSeen')).toBe('true');
    // Only reads: the recording needs no run, so nothing is created or decided.
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(calls.some((c) => c.path.startsWith('/runs/'))).toBe(false);
  });

  it('REQ-365: the overview with the list open sends only GETs', async () => {
    const { calls } = renderSignedIn({ hash: '#/', routes: routes() });
    const region = await panel();
    await waitFor(() => {
      expect(within(region).getByText(/0 of 4 done/)).toBeInTheDocument();
    });
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    // The overview keeps off the workflows list (REQ-248), and so does the list.
    expect(calls.some((c) => c.path.startsWith('/workflows'))).toBe(false);
  });

  it('REQ-365: a read that fails counts as not done', async () => {
    renderSignedIn({
      hash: '#/',
      routes: {
        'GET /runs': () => apiError(500, 'internal', 'down'),
        [`GET ${APPROVED}`]: () => apiError(500, 'internal', 'down'),
        [`GET ${REJECTED}`]: () => apiError(500, 'internal', 'down'),
      },
    });
    await waitFor(async () => {
      const states = await itemStates();
      expect(states[1]).toMatch(/To do: Start a run/);
      expect(states[2]).toMatch(/To do: Approve or reject a step/);
    });
  });

  it('REQ-365: with every item done the list says so', async () => {
    window.localStorage.setItem('relay.gettingStarted.builderOpened', 'true');
    window.localStorage.setItem('relay.gettingStarted.sampleSeen', 'true');
    renderSignedIn({
      hash: '#/',
      routes: routes({
        runs: { runs: [summaryOf(runOf('wf_expense_approval'))], next_cursor: null },
        approved: [decided],
      }),
    });
    const region = await panel();
    expect(await within(region).findByText(/All done/)).toBeInTheDocument();
  });

  it('REQ-365: Hide dismisses the list for good and the Help menu brings it back', async () => {
    const user = userEvent.setup();
    const first = renderSignedIn({ hash: '#/', routes: routes() });
    const region = await panel();
    await user.click(within(region).getByRole('button', { name: 'Hide' }));
    expect(screen.queryByRole('region', { name: 'Getting started' })).toBeNull();
    // Focus lands on the page heading, not the document body.
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 1, name: 'Overview' }),
    );
    first.unmount();

    // Still hidden after a reload, and a hidden list reads nothing.
    const second = renderSignedIn({ hash: '#/', routes: routes() });
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    expect(screen.queryByRole('region', { name: 'Getting started' })).toBeNull();
    expect(second.calls.some((c) => c.path.startsWith('/approvals?status=approved'))).toBe(false);
    second.unmount();

    // From another page, Help > Getting started opens the overview with the list.
    renderSignedIn({ hash: '#/getting-started/sample-run', routes: routes() });
    await screen.findByRole('heading', { level: 1, name: 'Sample run' });
    await user.click(await screen.findByRole('button', { name: 'Help' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Getting started' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(await panel()).toBeInTheDocument();
  });

  it("REQ-365: a token tab's home has no getting-started list", async () => {
    renderConsole({ hash: '#/', routes: { 'GET /workflows': () => json(200, []) } });
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('region', { name: 'Getting started' })).toBeNull();
  });

  it("REQ-365: a token tab can't open the sample run", async () => {
    renderConsole({ hash: '#/getting-started/sample-run' });
    expect(
      await screen.findByRole('heading', { level: 1, name: /not found/i }),
    ).toBeInTheDocument();
  });

  it('REQ-365: the list has no axe violations', async () => {
    const { container } = renderSignedIn({ hash: '#/', routes: routes() });
    const region = await panel();
    await waitFor(() => {
      expect(within(region).getByText(/0 of 4 done/)).toBeInTheDocument();
    });
    expect(await axeViolations(container)).toEqual([]);
  });
});
