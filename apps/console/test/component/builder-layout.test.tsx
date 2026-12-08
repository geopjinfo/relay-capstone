// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  WorkflowUiRequest,
  type CatalogNode,
  type ValidateResponse,
  type WorkflowUi,
} from '@relay/contract';
import { buildGraph } from '../../src/builder/graph-model.js';
import { layoutGraph } from '../../src/builder/layout.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-326 part three: in production the builder opens with the stored layout and saves it back.
const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const laid = layoutGraph(buildGraph(workflow.definition));
const at = (id: string) => {
  const n = laid.nodes.find((c) => c.id === id);
  if (n === undefined) throw new Error(`no card ${id}`);
  return n.position;
};
const STORED: WorkflowUi = {
  schema: 1,
  nodes: {
    classify: { ...at('classify'), label: 'Sort the ticket' },
    notify_support: { x: at('notify_support').x + 300, y: at('notify_support').y },
  },
  notes: [{ id: 'n1', x: 0, y: 0, w: 100, h: 40, text: 'Owned by support' }],
  groups: [],
};
// Just enough of the notify entry for its form to show a field.
const NOTIFY: CatalogNode = {
  type: 'notify',
  source: 'pack',
  description: null,
  side_effect: true,
  requires_approval: false,
  branches: [],
  params_schema: {
    type: 'object',
    properties: {
      channel: { type: 'string' },
      to: { type: 'string' },
      message: { type: 'string' },
    },
    required: ['channel', 'to', 'message'],
    additionalProperties: false,
  },
  templatable: [],
  output_schema: null,
  output_schema_param: null,
  ui: {
    name: 'Notify',
    description: 'Notify.',
    icon: 'box',
    category: 'app',
    fields: { to: { label: 'To' } },
  },
};
const THEIRS: WorkflowUi = {
  ...STORED,
  notes: [...STORED.notes, { id: 'n2', x: 10, y: 10, w: 100, h: 40, text: 'Check with finance' }],
};
const flags = (profile: string) => json(200, { profile, flags: [] });
const view = (revision: number, ui: WorkflowUi = STORED) =>
  json(200, { workflow, ui, revision, updated_at: null });
const SAVE = `PUT /workflows/${WF}/builder/ui`;
const saves = (calls: readonly Recorded[]) => calls.filter((c) => `${c.method} ${c.path}` === SAVE);
const savedUi = (call: Recorded | undefined): WorkflowUi =>
  WorkflowUiRequest.parse(JSON.parse(call?.body ?? '{}')).ui;

async function openBuilder(routes: Record<string, Responder> = {}, profile = 'production') {
  const shown = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => flags(profile),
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
  return { ...shown, canvas };
}

const cardOf = (root: ParentNode, id: string): HTMLElement => {
  const el = [...root.querySelectorAll<HTMLElement>('.react-flow__node')].find(
    (n) => n.dataset['id'] === id,
  );
  if (el === undefined) throw new Error(`no card ${id}`);
  return el;
};

/** Selects a card and moves it one step down with the keyboard, as REQ-315 allows. */
function nudge(root: ParentNode, id: string): void {
  const card = cardOf(root, id);
  act(() => {
    card.focus();
  });
  fireEvent.keyDown(card, { key: 'Enter' });
  fireEvent.keyDown(card, { key: 'ArrowDown' });
}

describe('the builder keeps its layout (REQ-326 part three)', () => {
  it('REQ-326: opens with the stored names and the cards placed by hand where they were left', async () => {
    const { canvas, calls } = await openBuilder();
    expect(within(canvas).getByText('Sort the ticket')).toBeInTheDocument();
    const moved = at('notify_support');
    await waitFor(() => {
      expect(cardOf(canvas, 'notify_support').style.transform).toContain(
        `translate(${String(moved.x + 300)}px`,
      );
    });
    // Opening saves nothing.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(saves(calls)).toEqual([]);
  });

  it('REQ-326: a card moved by hand is saved once changes pause, at the open revision, keeping the notes', async () => {
    const { canvas, calls } = await openBuilder();
    nudge(canvas, 'route');
    await waitFor(
      () => {
        expect(saves(calls)).toHaveLength(1);
      },
      { timeout: 3_000 },
    );
    const [call] = saves(calls);
    expect(call?.headers.get('if-match')).toBe('"4"');
    const ui = savedUi(call);
    expect(ui.nodes['route']?.y).toBeGreaterThan(at('route').y);
    expect(ui.nodes['classify']).toEqual({ ...at('classify'), label: 'Sort the ticket' });
    expect(ui.notes).toEqual(STORED.notes);
    // The next save goes at the revision this one returned.
    nudge(canvas, 'route');
    await waitFor(
      () => {
        expect(saves(calls)).toHaveLength(2);
      },
      { timeout: 3_000 },
    );
    expect(saves(calls)[1]?.headers.get('if-match')).toBe('"5"');
  });

  it('REQ-326: Tidy puts every card back on the layout and saves that', async () => {
    const { canvas, calls } = await openBuilder();
    act(() => {
      within(canvas).getByRole('button', { name: 'Tidy' }).click();
    });
    await waitFor(
      () => {
        expect(saves(calls)).toHaveLength(1);
      },
      { timeout: 3_000 },
    );
    expect(savedUi(saves(calls)[0]).nodes['notify_support']).toEqual(at('notify_support'));
  });

  it('REQ-326: a save another tab beat reads the current revision and saves this layout over it', async () => {
    let first = true;
    const { canvas, calls } = await openBuilder({
      [SAVE]: () => {
        if (first) {
          first = false;
          return apiError(409, 'revision_conflict', 'stale');
        }
        return json(200, { ui: STORED, revision: 9, updated_at: '2026-12-08T10:00:00Z' });
      },
      // After the refused save, another tab's revision 8 is current, with a note it added.
      [`GET /workflows/${WF}/builder`]: () => (first ? view(4) : view(8, THEIRS)),
    });
    nudge(canvas, 'route');
    await waitFor(
      () => {
        expect(saves(calls)).toHaveLength(2);
      },
      { timeout: 3_000 },
    );
    expect(saves(calls).map((c) => c.headers.get('if-match'))).toEqual(['"4"', '"8"']);
    // Saved over what the other tab wrote, keeping its note.
    expect(savedUi(saves(calls)[1]).notes).toEqual(THEIRS.notes);
    expect(savedUi(saves(calls)[1]).nodes['route']?.y).toBeGreaterThan(at('route').y);
  });

  it('REQ-326: a failed save says so, and the builder keeps working', async () => {
    const { canvas } = await openBuilder({
      [SAVE]: () => apiError(500, 'internal', 'database down'),
    });
    nudge(canvas, 'route');
    expect(
      await screen.findByText(/The layout didn't save: database down/, {}, { timeout: 3_000 }),
    ).toBeInTheDocument();
  });

  it('REQ-326: outside production the layout stays page state: no read and no save', async () => {
    const { canvas, calls } = await openBuilder({}, 'graded');
    nudge(canvas, 'route');
    await new Promise((r) => setTimeout(r, 1_200));
    expect(calls.some((c) => c.path === `/workflows/${WF}/builder`)).toBe(false);
    expect(saves(calls)).toEqual([]);
  });

  it('REQ-326: a new step name is saved as the card label', async () => {
    const { canvas, calls } = await openBuilder();
    const user = userEvent.setup();
    cardOf(canvas, 'refund_gate').focus();
    await user.keyboard('{Enter}');
    const form = await screen.findByRole('region', { name: /^Settings/ });
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Refund approval');
    await waitFor(
      () => {
        expect(savedUi(saves(calls).at(-1)).nodes['refund_gate']?.label).toBe('Refund approval');
      },
      { timeout: 3_000 },
    );
  });

  it('REQ-326: changing a setting or opening with warnings saves nothing, because the layout did not change', async () => {
    const warned: ValidateResponse = {
      ...CLEAN,
      warnings: [
        {
          code: 'approval_already_used',
          path: 'nodes.4',
          node_id: 'issue_refund',
          field: null,
          message: 'an earlier step used the approval',
        },
      ],
    };
    const { canvas, calls } = await openBuilder({
      'POST /workflows/validate': () => json(200, warned),
      'GET /catalog': () => json(200, { nodes: [NOTIFY], triggers: [] }),
    });
    await waitFor(() => {
      expect(cardOf(canvas, 'issue_refund')).toHaveTextContent('1 to check');
    });
    const user = userEvent.setup();
    cardOf(canvas, 'notify_support').focus();
    await user.keyboard('{Enter}');
    const form = await screen.findByRole('region', { name: /^Settings/ });
    await user.type(within(form).getByRole('textbox', { name: 'To' }), '-team');
    await new Promise((r) => setTimeout(r, 1_500));
    expect(saves(calls)).toEqual([]);
  });

  it('REQ-326: after a failed save the next change saves the latest layout', async () => {
    let fail = true;
    const { canvas, calls } = await openBuilder({
      [SAVE]: () =>
        fail
          ? apiError(500, 'internal', 'database down')
          : json(200, { ui: STORED, revision: 5, updated_at: '2026-12-08T10:00:00Z' }),
    });
    nudge(canvas, 'route');
    await screen.findByText(/The layout didn't save/, {}, { timeout: 3_000 });
    fail = false;
    nudge(canvas, 'route');
    await waitFor(
      () => {
        expect(saves(calls)).toHaveLength(2);
      },
      { timeout: 3_000 },
    );
    const [one, two] = saves(calls).map((c) => savedUi(c).nodes['route']?.y ?? 0);
    expect(two).toBeGreaterThan(one ?? 0);
    expect(saves(calls)[1]?.headers.get('if-match')).toBe('"4"');
  });

  it('REQ-326: a layout that fails to load still opens the builder, saving nothing', async () => {
    const { canvas, calls } = await openBuilder({
      [`GET /workflows/${WF}/builder`]: () => apiError(500, 'internal', 'boom'),
    });
    nudge(canvas, 'route');
    await new Promise((r) => setTimeout(r, 1_200));
    expect(saves(calls)).toEqual([]);
  });
});
