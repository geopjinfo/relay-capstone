// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WorkflowUiRequest, type ValidateResponse, type WorkflowUi } from '@relay/contract';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-326 part four: groups of steps, framed on the canvas and kept in the layout sidecar.
const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const STORED: WorkflowUi = {
  schema: 1,
  nodes: {
    classify: { x: 162, y: 144, group_id: 'g1' },
    route: { x: 162, y: 288, group_id: 'g1' },
  },
  notes: [],
  groups: [{ id: 'g1', label: 'Intake' }],
};
const SAVE = `PUT /workflows/${WF}/builder/ui`;
const saves = (calls: readonly Recorded[]) => calls.filter((c) => `${c.method} ${c.path}` === SAVE);
const lastSaved = (calls: readonly Recorded[]): WorkflowUi =>
  WorkflowUiRequest.parse(JSON.parse(saves(calls).at(-1)?.body ?? '{}')).ui;

async function openBuilder(routes: Record<string, Responder> = {}, profile = 'production') {
  const shown = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => json(200, { profile, flags: [] }),
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      [`GET /workflows/${WF}/builder`]: () =>
        json(200, { workflow, ui: STORED, revision: 4, updated_at: null }),
      [SAVE]: () => json(200, { ui: STORED, revision: 5, updated_at: '2026-12-08T10:00:00Z' }),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
      ...routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...shown, canvas, user: userEvent.setup() };
}

const groupsPanel = (): HTMLElement => screen.getByRole('region', { name: 'Groups' });
const card = (canvas: HTMLElement, id: string): HTMLElement => {
  const el = canvas.querySelector(`[data-id="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return el;
};
const lastSave = async (calls: readonly Recorded[], check: (ui: WorkflowUi) => void) => {
  await waitFor(
    () => {
      expect(saves(calls).length).toBeGreaterThan(0);
      check(lastSaved(calls));
    },
    { timeout: 3_000 },
  );
};

describe('groups on the builder canvas (REQ-326 part four)', () => {
  it('REQ-326: opens with the stored groups framed on the canvas and listed, saving nothing', async () => {
    const { canvas, calls } = await openBuilder();
    expect(within(canvas).getByRole('group', { name: 'Group: Intake, 2 steps' })).toHaveTextContent(
      'Intake',
    );
    expect(within(groupsPanel()).getByRole('textbox', { name: 'Group 1 name' })).toHaveValue(
      'Intake',
    );
    expect(groupsPanel()).toHaveTextContent('2 steps: classify, route');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(saves(calls)).toEqual([]);
  });

  it('REQ-326: Group puts the selected steps in a new group, saved with their group ids', async () => {
    const { canvas, calls, user } = await openBuilder();
    card(canvas, 'refund_gate').focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Group' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Grouped 1 step as Group 2. Name it in the Groups list.',
    );
    expect(
      within(canvas).getByRole('group', { name: 'Group: Group 2, 1 step' }),
    ).toBeInTheDocument();
    await lastSave(calls, (ui) => {
      expect(ui.groups.map((g) => g.label)).toEqual(['Intake', 'Group 2']);
      expect(ui.nodes['refund_gate']?.group_id).toBe(ui.groups[1]?.id);
      expect(ui.nodes['classify']?.group_id).toBe('g1');
    });
  });

  it('REQ-326: a group renamed in the list is saved and its frame shows the name', async () => {
    const { canvas, calls, user } = await openBuilder();
    const name = within(groupsPanel()).getByRole('textbox', { name: 'Group 1 name' });
    await user.clear(name);
    await user.type(name, 'Sorting');
    expect(
      within(canvas).getByRole('group', { name: 'Group: Sorting, 2 steps' }),
    ).toBeInTheDocument();
    await lastSave(calls, (ui) => {
      expect(ui.groups).toEqual([{ id: 'g1', label: 'Sorting' }]);
    });
  });

  it('REQ-326: Select its steps selects the group, and Remove from group takes a step out', async () => {
    const { canvas, calls, user } = await openBuilder();
    await user.click(
      within(groupsPanel()).getByRole('button', { name: 'Select its steps: Intake' }),
    );
    expect(screen.getByRole('heading', { name: '2 steps selected' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove from group' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'The selected steps are in no group now. Intake had no steps left and is gone.',
    );
    expect(within(canvas).queryByRole('group', { name: /^Group: Intake/ })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Group 1 name' })).toBeNull();
    await lastSave(calls, (ui) => {
      expect(ui.nodes['classify']?.group_id).toBeUndefined();
      expect(ui.groups).toEqual([]);
    });
  });

  it('REQ-326: grouping steps already in a group moves them, and a group left empty goes', async () => {
    const { canvas, calls, user } = await openBuilder();
    await user.click(
      within(groupsPanel()).getByRole('button', { name: 'Select its steps: Intake' }),
    );
    await user.click(screen.getByRole('button', { name: 'Group' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Grouped 2 steps as Group 2. Name it in the Groups list. Intake had no steps left and is gone.',
    );
    expect(
      within(canvas).getByRole('group', { name: 'Group: Group 2, 2 steps' }),
    ).toBeInTheDocument();
    await lastSave(calls, (ui) => {
      expect(ui.groups.map((g) => g.label)).toEqual(['Group 2']);
      expect(ui.nodes['route']?.group_id).toBe(ui.groups[0]?.id);
    });
  });

  it('REQ-326: a deleted step no longer counts as a member', async () => {
    const { canvas, user } = await openBuilder();
    card(canvas, 'classify').focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(groupsPanel()).toHaveTextContent('1 step: route');
    });
    expect(
      within(canvas).getByRole('group', { name: 'Group: Intake, 1 step' }),
    ).toBeInTheDocument();
  });

  it('REQ-326: Ungroup removes the group and its frame; its steps stay', async () => {
    const { canvas, calls, user } = await openBuilder();
    await user.click(within(groupsPanel()).getByRole('button', { name: 'Ungroup Intake' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Ungrouped Intake. Its steps stay where they are.',
    );
    expect(within(canvas).queryByRole('group', { name: /^Group: Intake/ })).toBeNull();
    expect(card(canvas, 'classify')).toBeInTheDocument();
    await lastSave(calls, (ui) => {
      expect(ui.groups).toEqual([]);
      expect(ui.nodes['route']?.group_id).toBeUndefined();
    });
  });

  it('REQ-326: a frame is drawn, not a stop: no tab stop, no move help, and the arrows skip it', async () => {
    const { canvas } = await openBuilder();
    const frame = within(canvas).getByRole('group', { name: 'Group: Intake, 2 steps' });
    expect(frame).not.toHaveAttribute('tabindex');
    expect(frame).not.toHaveAttribute('aria-describedby');
    expect(frame.className).not.toContain('selectable');
    expect(frame.className).toContain('react-flow__node-frame');
    // classify sits under the frame's top edge in reading order; Up goes to the trigger.
    const classify = card(canvas, 'classify');
    act(() => {
      classify.focus();
    });
    fireEvent.keyDown(classify, { key: 'ArrowUp' });
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/trigger/);
  });

  it("REQ-326: outside production groups aren't offered", async () => {
    const { canvas, user } = await openBuilder({}, 'graded');
    card(canvas, 'refund_gate').focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: 'Group' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Groups' })).toBeNull();
  });
});
