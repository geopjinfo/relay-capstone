// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowUiRequest, type ValidateResponse, type WorkflowUi } from '@relay/contract';
import { buildGraph } from '../../src/builder/graph-model.js';
import { layoutGraph } from '../../src/builder/layout.js';
import { noteCardId } from '../../src/builder/notes.js';
import { movedWords } from '../../src/builder/canvas.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-518 part one: moving cards and notes is undone and redone like any other edit.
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
const flags = (profile: string) => json(200, { profile, flags: [] });
const view = (revision: number, ui: WorkflowUi = STORED) =>
  json(200, { workflow, ui, revision, updated_at: null });
const SAVE = `PUT /workflows/${WF}/builder/ui`;
const saves = (calls: readonly Recorded[]) => calls.filter((c) => `${c.method} ${c.path}` === SAVE);
const savedUi = (call: Recorded | undefined): WorkflowUi =>
  WorkflowUiRequest.parse(JSON.parse(call?.body ?? '{}')).ui;

async function openBuilder(routes: Record<string, Responder> = {}) {
  const shown = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => flags('production'),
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

/** Where a card is drawn, read off its transform. */
const placeOf = (root: ParentNode, id: string): { x: number; y: number } => {
  const found = /translate\((-?[\d.]+)px(?:, ?(-?[\d.]+)px)?\)/.exec(
    cardOf(root, id).style.transform,
  );
  if (found === null)
    throw new Error(`card ${id} is not placed: ${cardOf(root, id).style.transform}`);
  return { x: Number(found[1]), y: Number(found[2] ?? 0) };
};

async function placed(root: ParentNode, id: string): Promise<{ x: number; y: number }> {
  await waitFor(() => {
    expect(cardOf(root, id).style.transform).not.toBe('');
  });
  return placeOf(root, id);
}

function focusAndSelect(root: ParentNode, id: string): HTMLElement {
  const card = cardOf(root, id);
  act(() => {
    card.focus();
  });
  fireEvent.keyDown(card, { key: 'Enter' });
  return card;
}

// jsdom gives every box a zero size, which puts the pointer at the canvas edge, and React Flow
// then pans on its own for the rest of the test; a canvas-sized box keeps the drag in the middle.
function sizedBoxes(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 800, 400),
  );
}

// d3-drag takes the window off the event's view, which jsdom's constructor won't accept, and
// listens there for the move and the release.
function drag(card: HTMLElement, dx: number, dy: number): void {
  const mouse = (target: EventTarget, type: string, clientX: number, clientY: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
    Object.defineProperty(event, 'view', { value: window });
    target.dispatchEvent(event);
  };
  mouse(card, 'mousedown', 100, 100);
  mouse(window, 'mousemove', 100 + dx / 2, 100 + dy / 2);
  mouse(window, 'mousemove', 100 + dx, 100 + dy);
  mouse(window, 'mouseup', 100 + dx, 100 + dy);
}

const NOTE = noteCardId('n1');
const undoButton = () => screen.getByRole('button', { name: /^Undo/ });
const redoButton = () => screen.getByRole('button', { name: /^Redo/ });

describe('moves are edits: undo and redo take them back (REQ-518 part one)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('REQ-518: two selected cards dragged together are one undo step, and redo moves both again', async () => {
    sizedBoxes();
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    const classify = await placed(canvas, 'classify');
    const route = await placed(canvas, 'route');
    // Shift held with Enter adds to the selection (REQ-316).
    act(() => {
      cardOf(canvas, 'classify').focus();
    });
    await user.keyboard('{Enter}');
    act(() => {
      cardOf(canvas, 'route').focus();
    });
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    await waitFor(() => {
      expect(cardOf(canvas, 'route')).toHaveClass('selected');
    });
    expect(cardOf(canvas, 'classify')).toHaveClass('selected');
    drag(cardOf(canvas, 'route'), 120, 60);
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).not.toEqual(route);
    });
    const routeMoved = placeOf(canvas, 'route');

    const classifyMoved = placeOf(canvas, 'classify');
    expect(classifyMoved).not.toEqual(classify);

    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual(route);
    });
    expect(placeOf(canvas, 'classify')).toEqual(classify);

    await user.click(redoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual(routeMoved);
    });
    expect(placeOf(canvas, 'classify')).toEqual(classifyMoved);
  });

  it('REQ-518: an arrow key moves a selected card 16 px, Shift 64 px, and says so', async () => {
    const { canvas } = await openBuilder();
    const home = await placed(canvas, 'route');
    const card = focusAndSelect(canvas, 'route');
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y });
    });
    expect(screen.getByText('Moved the card right.')).toBeInTheDocument();
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowDown', shiftKey: true });
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y + 64 });
    });
    // The card keeps focus and its selection, so the next press moves it again.
    expect(cardOf(canvas, 'route')).toHaveFocus();
    expect(cardOf(canvas, 'route')).toHaveClass('selected');
  });

  it('REQ-518: a run of arrow presses is one undo step', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    const home = await placed(canvas, 'route');
    focusAndSelect(canvas, 'route');
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowUp']) {
      fireEvent.keyDown(cardOf(canvas, 'route'), { key });
    }
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 32, y: home.y - 16 });
    });
    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual(home);
    });
    // Nothing else to take back: the open draft is where history starts.
    await user.click(undoButton());
    expect(await screen.findByText('Nothing to undo.')).toBeInTheDocument();
  });

  it('REQ-518: an arrow key moves a selected note too, and undo puts it back', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    const home = await placed(canvas, NOTE);
    focusAndSelect(canvas, NOTE);
    fireEvent.keyDown(cardOf(canvas, NOTE), { key: 'ArrowDown' });
    await waitFor(() => {
      expect(placeOf(canvas, NOTE)).toEqual({ x: home.x, y: home.y + 16 });
    });
    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, NOTE)).toEqual(home);
    });
  });

  it('REQ-518: Tidy is undone like a move, putting hand-placed cards back', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    await waitFor(() => {
      expect(placeOf(canvas, 'notify_support').x).toBe(at('notify_support').x + 300);
    });
    await user.click(within(canvas).getByRole('button', { name: 'Tidy' }));
    await waitFor(() => {
      expect(placeOf(canvas, 'notify_support')).toEqual(at('notify_support'));
    });
    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'notify_support').x).toBe(at('notify_support').x + 300);
    });
  });

  it('REQ-518: a deleted note comes back with undo, and a note written in one go is one step', async () => {
    await openBuilder();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete note 1: Owned by support' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Delete note 1/ })).toBeNull();
    });
    await user.click(undoButton());
    const note = await screen.findByRole('textbox', { name: /note 1/i });
    await user.type(note, ' and finance');
    expect(note).toHaveValue('Owned by support and finance');
    await user.click(undoButton());
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: /note 1/i })).toHaveValue('Owned by support');
    });
  });

  it('REQ-518: an undone move and a redone one each save the layout', async () => {
    const { canvas, calls } = await openBuilder();
    const user = userEvent.setup();
    const home = await placed(canvas, 'route');
    focusAndSelect(canvas, 'route');
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowRight' });
    const saved = async (n: number) => {
      await waitFor(
        () => {
          expect(saves(calls)).toHaveLength(n);
        },
        { timeout: 3_000 },
      );
      return savedUi(saves(calls)[n - 1]).nodes['route'];
    };
    expect(await saved(1)).toMatchObject({ x: home.x + 16, y: home.y });
    await user.click(undoButton());
    expect(await saved(2)).toMatchObject(home);
    await user.click(redoButton());
    expect(await saved(3)).toMatchObject({ x: home.x + 16, y: home.y });
  });

  it('REQ-518: undo takes moves and step edits back in the order they happened, and an edit ends a run of presses', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    const home = await placed(canvas, 'route');
    focusAndSelect(canvas, 'route');
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowRight' });
    focusAndSelect(canvas, 'notify_support');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(within(canvas).queryByText('notify_support')).toBeNull();
    });
    focusAndSelect(canvas, 'route');
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowRight' });
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 32, y: home.y });
    });

    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y });
    });
    expect(within(canvas).queryByText('notify_support')).toBeNull();
    await user.click(undoButton());
    expect(await within(canvas).findByText('notify_support')).toBeInTheDocument();
    expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y });
    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual(home);
    });
  });

  it('REQ-518: an arrow key moves every selected card and note together and names what moved', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    const route = await placed(canvas, 'route');
    const classify = await placed(canvas, 'classify');
    const note = await placed(canvas, NOTE);
    act(() => {
      cardOf(canvas, 'classify').focus();
    });
    await user.keyboard('{Enter}');
    for (const id of ['route', NOTE]) {
      act(() => {
        cardOf(canvas, id).focus();
      });
      await user.keyboard('{Shift>}{Enter}{/Shift}');
    }
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowDown' });
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: route.x, y: route.y + 16 });
    });
    expect(placeOf(canvas, 'classify')).toEqual({ x: classify.x, y: classify.y + 16 });
    expect(placeOf(canvas, NOTE)).toEqual({ x: note.x, y: note.y + 16 });
    expect(screen.getByText('Moved 2 cards and the note down.')).toBeInTheDocument();
  });

  it('REQ-518: what an arrow move says names cards and notes apart', () => {
    expect(movedWords(1, 0)).toBe('the card');
    expect(movedWords(3, 0)).toBe('3 cards');
    expect(movedWords(0, 1)).toBe('the note');
    expect(movedWords(1, 2)).toBe('the card and 2 notes');
  });

  it('REQ-518: an arrow key on a card that is not selected still moves focus, not the selection', async () => {
    const { canvas } = await openBuilder();
    const route = await placed(canvas, 'route');
    const classify = await placed(canvas, 'classify');
    focusAndSelect(canvas, 'route');
    act(() => {
      cardOf(canvas, 'classify').focus();
    });
    fireEvent.keyDown(cardOf(canvas, 'classify'), { key: 'ArrowDown' });
    // Down goes to the next card in step order, which here is route.
    await waitFor(() => {
      expect(cardOf(canvas, 'route')).toHaveFocus();
    });
    expect(placeOf(canvas, 'classify')).toEqual(classify);
    expect(placeOf(canvas, 'route')).toEqual(route);
  });

  it('REQ-518: adding a note is an undo step, and writing two notes is two steps', async () => {
    await openBuilder();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Add a note/ }));
    const second = await screen.findByRole('textbox', { name: /note 2/i });
    await user.type(second, 'Second');
    await user.type(screen.getByRole('textbox', { name: /note 1/i }), '!');
    await user.click(undoButton());
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: /note 1/i })).toHaveValue('Owned by support');
    });
    expect(screen.getByRole('textbox', { name: /note 2/i })).toHaveValue('Second');
    await user.click(undoButton());
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: /note 2/i })).toHaveValue('');
    });
    await user.click(undoButton());
    await waitFor(() => {
      expect(screen.queryByRole('textbox', { name: /note 2/i })).toBeNull();
    });
  });

  it('REQ-518: a step name typed in one go is one undo step, and it ends a run of arrow presses', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    const home = await placed(canvas, 'route');
    focusAndSelect(canvas, 'route');
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowRight' });
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Triage');
    await within(canvas).findByText('Triage');
    act(() => {
      cardOf(canvas, 'route').focus();
    });
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowRight' });
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 32, y: home.y });
    });

    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y });
    });
    expect(within(canvas).getByText('Triage')).toBeInTheDocument();
    await user.click(undoButton());
    await waitFor(() => {
      expect(within(canvas).queryByText('Triage')).toBeNull();
    });
    expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y });
    await user.click(redoButton());
    expect(await within(canvas).findByText('Triage')).toBeInTheDocument();
  });

  it('REQ-518: grouping, naming a group and ungrouping are undo steps, and grouping ends a run of presses', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    const home = await placed(canvas, 'route');
    focusAndSelect(canvas, 'route');
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowRight' });
    await user.click(screen.getByRole('button', { name: 'Group' }));
    await within(canvas).findByRole('group', { name: 'Group: Group 1, 1 step' });
    act(() => {
      cardOf(canvas, 'route').focus();
    });
    fireEvent.keyDown(cardOf(canvas, 'route'), { key: 'ArrowRight' });
    const panel = screen.getByRole('region', { name: 'Groups' });
    const name = within(panel).getByRole('textbox', { name: 'Group 1 name' });
    await user.clear(name);
    await user.type(name, 'Sorting');
    await user.click(within(panel).getByRole('button', { name: 'Ungroup Sorting' }));
    await waitFor(() => {
      expect(within(canvas).queryByRole('group', { name: /^Group: / })).toBeNull();
    });

    await user.click(undoButton());
    expect(
      await within(canvas).findByRole('group', { name: 'Group: Sorting, 1 step' }),
    ).toBeInTheDocument();
    await user.click(undoButton());
    expect(
      await within(canvas).findByRole('group', { name: 'Group: Group 1, 1 step' }),
    ).toBeInTheDocument();
    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y });
    });
    await user.click(undoButton());
    await waitFor(() => {
      expect(within(canvas).queryByRole('group', { name: /^Group: / })).toBeNull();
    });
    expect(placeOf(canvas, 'route')).toEqual({ x: home.x + 16, y: home.y });
    await user.click(undoButton());
    await waitFor(() => {
      expect(placeOf(canvas, 'route')).toEqual(home);
    });
  });

  it('REQ-518: naming a group twice with a step between is two undo steps, not one', async () => {
    const { canvas } = await openBuilder();
    const user = userEvent.setup();
    focusAndSelect(canvas, 'route');
    await user.click(screen.getByRole('button', { name: 'Group' }));
    const panel = screen.getByRole('region', { name: 'Groups' });
    const name = within(panel).getByRole('textbox', { name: 'Group 1 name' });
    await user.clear(name);
    await user.type(name, 'Sorting');
    // Leaving the field ends the typing round, as it does for a step name.
    await user.click(screen.getByRole('textbox', { name: 'Name' }));
    await user.type(name, ' desk');
    await within(canvas).findByRole('group', { name: 'Group: Sorting desk, 1 step' });

    await user.click(undoButton());
    expect(
      await within(canvas).findByRole('group', { name: 'Group: Sorting, 1 step' }),
    ).toBeInTheDocument();
    await user.click(undoButton());
    expect(
      await within(canvas).findByRole('group', { name: 'Group: Group 1, 1 step' }),
    ).toBeInTheDocument();
  });
});
