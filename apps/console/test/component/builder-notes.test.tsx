// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WorkflowUiRequest, type ValidateResponse, type WorkflowUi } from '@relay/contract';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { layoutGraph } from '../../src/builder/layout.js';
import { NOTES_MAX } from '../../src/builder/notes.js';

// REQ-326 part four: notes on the builder canvas, kept in the layout sidecar.
const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const laid = layoutGraph(buildGraph(workflow.definition));
const at = (id: string) => laid.nodes.find((c) => c.id === id)?.position;
const NOTE = { id: 'n1', x: -400, y: -200, w: 220, h: 96, text: 'Owned by support' };
const STORED: WorkflowUi = { schema: 1, nodes: {}, notes: [NOTE], groups: [] };
const view = (revision: number, ui: WorkflowUi = STORED) =>
  json(200, { workflow, ui, revision, updated_at: null });
const SAVE = `PUT /workflows/${WF}/builder/ui`;
const saves = (calls: readonly Recorded[]) => calls.filter((c) => `${c.method} ${c.path}` === SAVE);
const savedUi = (call: Recorded | undefined): WorkflowUi =>
  WorkflowUiRequest.parse(JSON.parse(call?.body ?? '{}')).ui;
const lastSaved = (calls: readonly Recorded[]): WorkflowUi => savedUi(saves(calls).at(-1));

async function openBuilder(routes: Record<string, Responder> = {}, profile = 'production') {
  const shown = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => json(200, { profile, flags: [] }),
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      [`GET /workflows/${WF}/builder`]: () => view(4),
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

const notesPanel = (): HTMLElement => screen.getByRole('region', { name: 'Notes' });
const saved = async (calls: readonly Recorded[], n: number): Promise<void> => {
  await waitFor(
    () => {
      expect(saves(calls)).toHaveLength(n);
    },
    { timeout: 3_000 },
  );
};

describe('notes on the builder canvas (REQ-326 part four)', () => {
  it('REQ-326: opens with the stored notes on the canvas and in the Notes list, saving nothing', async () => {
    const { canvas, calls } = await openBuilder();
    expect(
      within(canvas).getByRole('group', { name: 'Note 1: Owned by support' }),
    ).toHaveTextContent('Owned by support');
    expect(within(notesPanel()).getByRole('textbox', { name: 'Note 1' })).toHaveValue(
      'Owned by support',
    );
    await new Promise((r) => setTimeout(r, 1_000));
    expect(saves(calls)).toEqual([]);
  });

  it('REQ-326: Add a note puts focus in its text, and what is written is drawn and saved', async () => {
    const { canvas, calls, user } = await openBuilder();
    await user.click(within(notesPanel()).getByRole('button', { name: 'Add a note' }));
    const text = within(notesPanel()).getByRole('textbox', { name: 'Note 2' });
    expect(text).toHaveFocus();
    await user.keyboard('Refunds over $500 need finance');
    expect(
      within(canvas).getByRole('group', { name: 'Note 2: Refunds over $500 need finance' }),
    ).toBeInTheDocument();
    await waitFor(
      () => {
        expect(lastSaved(calls).notes.map((n) => n.text)).toEqual([
          'Owned by support',
          'Refunds over $500 need finance',
        ]);
      },
      { timeout: 3_000 },
    );
    const added = lastSaved(calls).notes[1];
    expect(added?.id).toMatch(/^note_/);
    expect(added?.y).toBeLessThan(0);
  });

  it('REQ-326: deleting a note takes it off the canvas and out of the saved layout', async () => {
    const { canvas, calls, user } = await openBuilder();
    await user.click(
      within(notesPanel()).getByRole('button', { name: 'Delete note 1: Owned by support' }),
    );
    expect(within(canvas).queryByRole('group', { name: /^Note:/ })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Deleted the note.');
    expect(within(notesPanel()).getByRole('button', { name: 'Add a note' })).toHaveFocus();
    await saved(calls, 1);
    expect(lastSaved(calls).notes).toEqual([]);
  });

  it('REQ-326: a note moved on the canvas by keyboard is saved at its new place', async () => {
    const { canvas, calls } = await openBuilder();
    const card = within(canvas).getByRole('group', { name: 'Note 1: Owned by support' });
    act(() => {
      card.focus();
    });
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'ArrowDown' });
    await saved(calls, 1);
    const [note] = lastSaved(calls).notes;
    expect(note?.x).toBe(NOTE.x);
    expect(note?.y).toBeGreaterThan(NOTE.y);
    // A note isn't a step: the steps stay on the layout.
    expect(lastSaved(calls).nodes['route']).toEqual(at('route'));
  });

  it('REQ-326: Tidy leaves a note moved by hand where it is', async () => {
    const { canvas, calls } = await openBuilder();
    const card = within(canvas).getByRole('group', { name: 'Note 1: Owned by support' });
    act(() => {
      card.focus();
    });
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'ArrowDown' });
    await saved(calls, 1);
    const moved = card.style.transform;
    expect(moved).not.toBe(`translate(${String(NOTE.x)}px, ${String(NOTE.y)}px)`);
    act(() => {
      within(canvas).getByRole('button', { name: 'Tidy' }).click();
    });
    await waitFor(() => {
      expect(
        within(canvas).getByRole('group', { name: 'Note 1: Owned by support' }).style.transform,
      ).toBe(moved);
    });
  });

  it('REQ-326: Show on canvas focuses the note card', async () => {
    const { canvas, user } = await openBuilder();
    await user.click(within(notesPanel()).getByRole('button', { name: 'Show on canvas: note 1' }));
    await waitFor(() => {
      expect(within(canvas).getByRole('group', { name: 'Note 1: Owned by support' })).toHaveFocus();
    });
  });

  it('REQ-326: a note selected on the canvas is no step selection, and picking a step clears it', async () => {
    const { canvas } = await openBuilder();
    const card = within(canvas).getByRole('group', { name: 'Note 1: Owned by support' });
    act(() => {
      card.focus();
    });
    fireEvent.keyDown(card, { key: 'Enter' });
    await waitFor(() => {
      expect(card).toHaveClass('selected');
    });
    expect(screen.getByRole('heading', { name: 'No step selected' })).toBeInTheDocument();
    const row = [...document.querySelectorAll<HTMLElement>('[data-step-row]')].find(
      (b) => b.querySelector('code')?.textContent === 'route',
    );
    act(() => {
      row?.click();
    });
    await waitFor(() => {
      expect(
        within(canvas).getByRole('group', { name: 'Note 1: Owned by support' }),
      ).not.toHaveClass('selected');
    });
    expect(screen.getByRole('heading', { name: 'Step route' })).toBeInTheDocument();
  });

  it('REQ-326: at 200 notes Add a note is off and says why', async () => {
    const many = Array.from({ length: NOTES_MAX }, (_, i) => ({ ...NOTE, id: `n${String(i)}` }));
    await openBuilder({
      [`GET /workflows/${WF}/builder`]: () => view(4, { ...STORED, notes: many }),
    });
    expect(within(notesPanel()).getByRole('button', { name: 'Add a note' })).toBeDisabled();
    expect(notesPanel()).toHaveTextContent('A workflow keeps up to 200 notes.');
  });

  it('REQ-326: on a conflict, a note another tab added is kept and one deleted here stays deleted', async () => {
    let first = true;
    const theirs: WorkflowUi = {
      ...STORED,
      notes: [NOTE, { id: 'n9', x: 0, y: 0, w: 100, h: 40, text: 'From the other tab' }],
    };
    const { calls, user } = await openBuilder({
      [SAVE]: () => {
        if (first) {
          first = false;
          return apiError(409, 'revision_conflict', 'stale');
        }
        return json(200, { ui: theirs, revision: 9, updated_at: '2026-12-08T10:00:00Z' });
      },
      [`GET /workflows/${WF}/builder`]: () => (first ? view(4) : view(8, theirs)),
    });
    await user.click(
      within(notesPanel()).getByRole('button', { name: 'Delete note 1: Owned by support' }),
    );
    await saved(calls, 2);
    expect(lastSaved(calls).notes.map((n) => n.id)).toEqual(['n9']);
  });

  it("REQ-326: outside production notes aren't offered, since nothing would keep them", async () => {
    await openBuilder({}, 'graded');
    expect(screen.queryByRole('region', { name: 'Notes' })).toBeNull();
  });
});
