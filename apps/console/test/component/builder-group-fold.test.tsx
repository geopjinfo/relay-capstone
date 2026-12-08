// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WorkflowUiRequest, type ValidateResponse, type WorkflowUi } from '@relay/contract';
import { json, type Recorded } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-326 part five: a folded group is drawn as one card, and the fold is kept in the layout.
const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const ui = (collapsed: boolean): WorkflowUi => ({
  schema: 1,
  nodes: {
    classify: { x: 162, y: 144, group_id: 'g1' },
    route: { x: 162, y: 288, group_id: 'g1' },
  },
  notes: [],
  groups: [{ id: 'g1', label: 'Intake', ...(collapsed ? { collapsed: true } : {}) }],
});
const SAVE = `PUT /workflows/${WF}/builder/ui`;
const saves = (calls: readonly Recorded[]) => calls.filter((c) => `${c.method} ${c.path}` === SAVE);
const lastSaved = (calls: readonly Recorded[]): WorkflowUi =>
  WorkflowUiRequest.parse(JSON.parse(saves(calls).at(-1)?.body ?? '{}')).ui;

async function openBuilder(stored: WorkflowUi) {
  const shown = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      [`GET /workflows/${WF}/builder`]: () =>
        json(200, { workflow, ui: stored, revision: 4, updated_at: null }),
      [SAVE]: () => json(200, { ui: stored, revision: 5, updated_at: '2026-12-08T10:00:00Z' }),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...shown, canvas, user: userEvent.setup() };
}

const cardIn = (canvas: HTMLElement, id: string): Element | null =>
  canvas.querySelector(`[data-id="${id}"]`);
const groups = (): HTMLElement => screen.getByRole('region', { name: 'Groups' });
const saved = async (calls: readonly Recorded[], check: (ui: WorkflowUi) => void) => {
  await waitFor(
    () => {
      expect(saves(calls).length).toBeGreaterThan(0);
      check(lastSaved(calls));
    },
    { timeout: 3_000 },
  );
};

describe('folding a group (REQ-326 part five)', () => {
  it('REQ-326: a group stored folded opens as one card in place of its steps, saving nothing', async () => {
    const { canvas, calls } = await openBuilder(ui(true));
    expect(
      within(canvas).getByRole('group', { name: 'Group Intake, folded: 2 steps' }),
    ).toHaveTextContent('Intake, folded: 2 steps');
    expect(cardIn(canvas, 'classify')).toBeNull();
    expect(cardIn(canvas, 'route')).toBeNull();
    expect(within(groups()).getByRole('button', { name: 'Unfold Intake' })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(saves(calls)).toEqual([]);
  });

  it('REQ-326: Fold in the Groups list folds the group and saves the fold', async () => {
    const { canvas, calls, user } = await openBuilder(ui(false));
    await user.click(within(groups()).getByRole('button', { name: 'Fold Intake' }));
    expect(screen.getByRole('status')).toHaveTextContent('Folded Intake into one card.');
    expect(
      within(canvas).getByRole('group', { name: 'Group Intake, folded: 2 steps' }),
    ).toBeInTheDocument();
    expect(cardIn(canvas, 'route')).toBeNull();
    // A folded group draws no frame; its card carries the name.
    expect(within(canvas).queryByRole('group', { name: /^Group: Intake/ })).toBeNull();
    await saved(calls, (u) => {
      expect(u.groups).toEqual([{ id: 'g1', label: 'Intake', collapsed: true }]);
    });
  });

  it("REQ-326: the card's Expand unfolds the group and, by keyboard, focuses its first step", async () => {
    const { canvas, calls, user } = await openBuilder(ui(true));
    const expand = within(canvas).getByRole('button', { name: 'Expand group Intake, 2 steps' });
    expand.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(cardIn(canvas, 'classify')).toHaveFocus();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Unfolded Intake.');
    await saved(calls, (u) => {
      expect(u.groups).toEqual([{ id: 'g1', label: 'Intake' }]);
    });
  });

  it('REQ-326: Unfold in the Groups list draws the steps again and saves the group open', async () => {
    const { canvas, calls, user } = await openBuilder(ui(true));
    await user.click(within(groups()).getByRole('button', { name: 'Unfold Intake' }));
    expect(screen.getByRole('status')).toHaveTextContent('Unfolded Intake.');
    await waitFor(() => {
      expect(cardIn(canvas, 'route')).not.toBeNull();
    });
    expect(within(canvas).queryByRole('group', { name: /folded/ })).toBeNull();
    await saved(calls, (u) => {
      expect(u.groups).toEqual([{ id: 'g1', label: 'Intake' }]);
    });
  });

  it('REQ-326: finding a step a folded group hides unfolds the group and goes to the step', async () => {
    const { canvas, user } = await openBuilder(ui(true));
    await user.type(screen.getByRole('combobox', { name: 'Find a step' }), 'route');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(cardIn(canvas, 'route')).toHaveFocus();
    });
    expect(within(groups()).getByRole('button', { name: 'Fold Intake' })).toBeInTheDocument();
  });
});
