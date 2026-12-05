// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const CATALOG = {
  nodes: [
    { type: 'delay', description: null, ui: { name: 'Wait', description: 'Pause the run' } },
    { type: 'notify', description: 'Send a message', ui: null },
  ],
};

async function openBuilder() {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, CATALOG),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, canvas, user: userEvent.setup() };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const status = () => screen.getByRole('status');

// Selected the way a keyboard user does: focus the card, then Enter.
async function select(
  user: ReturnType<typeof userEvent.setup>,
  target: HTMLElement,
): Promise<void> {
  target.focus();
  await user.keyboard('{Enter}');
}

describe('builder editing', () => {
  it('REQ-316: "+" on an edge opens the palette and adds the picked step there', async () => {
    const { canvas, user } = await openBuilder();
    const plus = within(canvas).getByRole('button', {
      name: 'Add a step: classify to route',
    });
    await user.click(plus);
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    expect(within(dialog).getByText('The new step goes after classify.')).toBeInTheDocument();
    await user.type(within(dialog).getByRole('searchbox', { name: 'Filter steps' }), 'pause');
    expect(within(dialog).queryByRole('radio', { name: /Send a message/ })).toBeNull();
    await user.click(within(dialog).getByRole('radio', { name: /Wait/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    await waitFor(() => {
      expect(card(canvas, 'delay')).toBeInTheDocument();
    });
    expect(status()).toHaveTextContent('Added delay.');
    // The new step is selected, so its actions are at hand.
    expect(screen.getByRole('heading', { name: 'Step delay' })).toBeInTheDocument();
  });

  it('REQ-316: undo and redo step through edits, by button and by key on the canvas', async () => {
    const { canvas, user } = await openBuilder();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(status()).toHaveTextContent('Nothing to undo.');
    // The same words again still change the live region, so they're read again.
    const before = status().textContent;
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(status().textContent).not.toBe(before);
    await select(user, card(canvas, 'notify_support'));
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(within(canvas).queryByText('notify_support')).toBeNull();
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await within(canvas).findByText('notify_support')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Redo' }));
    await waitFor(() => {
      expect(within(canvas).queryByText('notify_support')).toBeNull();
    });
    fireEvent.keyDown(card(canvas, 'classify'), { key: 'z', ctrlKey: true });
    expect(await within(canvas).findByText('notify_support')).toBeInTheDocument();
    fireEvent.keyDown(card(canvas, 'classify'), { key: 'Z', ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(within(canvas).queryByText('notify_support')).toBeNull();
    });
  });

  it('REQ-316: deleting a condition asks which branch to keep', async () => {
    const { canvas, user } = await openBuilder();
    await select(user, card(canvas, 'route'));
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete step' });
    await user.click(within(dialog).getByRole('radio', { name: 'Keep the No branch' }));
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(within(canvas).queryByText('refund_gate')).toBeNull();
    });
    expect(within(canvas).getByText('notify_support')).toBeInTheDocument();
    expect(within(canvas).queryByText('route')).toBeNull();
  });

  it('REQ-316: Connect to… points a way out at another step, and Set as entry moves the trigger', async () => {
    const { canvas, user } = await openBuilder();
    await select(user, card(canvas, 'notify_support'));
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Then: connect to' }),
      'notify_customer',
    );
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(status()).toHaveTextContent('notify_support Then now goes to notify_customer.');
    expect(screen.getByRole('button', { name: 'Connect' })).toHaveFocus();
    expect(screen.getByRole('combobox', { name: 'Then: connect to' })).toHaveValue(
      'notify_customer',
    );
    await user.click(screen.getByRole('button', { name: 'Set as entry' }));
    expect(status()).toHaveTextContent('The trigger now starts at notify_support.');
    expect(screen.getByRole('button', { name: 'Set as entry' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('REQ-316: Shift with Enter adds steps to the selection, which delete together, and focus stays in the panel', async () => {
    const { canvas, user } = await openBuilder();
    await select(user, card(canvas, 'refund_gate'));
    await user.keyboard('{Shift>}');
    await select(user, card(canvas, 'issue_refund'));
    await user.keyboard('{/Shift}');
    expect(screen.getByRole('heading', { name: '2 steps selected' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete steps' }));
    await waitFor(() => {
      expect(within(canvas).queryByText('issue_refund')).toBeNull();
    });
    expect(within(canvas).queryByText('refund_gate')).toBeNull();
    expect(status()).toHaveTextContent('Deleted refund_gate, issue_refund.');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'No step selected' })).toHaveFocus();
    });
  });

  it('REQ-316: copy puts the selection on the clipboard as plain text, and paste adds a copy', async () => {
    const { canvas, user } = await openBuilder();
    await select(user, card(canvas, 'notify_support'));
    const store = new Map<string, string>();
    const clipboardData = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? '',
    };
    const copy = createEvent.copy(card(canvas, 'notify_support'));
    Object.defineProperty(copy, 'clipboardData', { value: clipboardData });
    fireEvent(card(canvas, 'notify_support'), copy);
    expect([...store.keys()]).toEqual(['text/plain']);
    expect(store.get('text/plain')).toContain('"kind": "relay.steps"');
    expect(status()).toHaveTextContent('Copied 1 step.');

    const paste = createEvent.paste(card(canvas, 'notify_support'));
    Object.defineProperty(paste, 'clipboardData', { value: clipboardData });
    fireEvent(card(canvas, 'notify_support'), paste);
    expect(await within(canvas).findByText('notify_support_copy')).toBeInTheDocument();
    expect(status()).toHaveTextContent('Pasted 1 step.');

    const junk = createEvent.paste(card(canvas, 'classify'));
    Object.defineProperty(junk, 'clipboardData', { value: { getData: () => 'hello' } });
    fireEvent(card(canvas, 'classify'), junk);
    expect(status()).toHaveTextContent("The clipboard doesn't hold copied steps.");
  });

  it('REQ-316: the builder with its edit controls has no axe violations', async () => {
    const { container, canvas, user } = await openBuilder();
    await select(user, card(canvas, 'route'));
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-316: "Add a step" on a way out adds there, and focus lands on the new step\'s actions', async () => {
    const { canvas, user } = await openBuilder();
    await select(user, card(canvas, 'route'));
    await user.click(screen.getByRole('button', { name: 'Add a step on No' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    expect(
      within(dialog).getByText('The new step goes after route, on its No branch.'),
    ).toBeVisible();
    await user.click(within(dialog).getByRole('radio', { name: /Send a message/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    const heading = await screen.findByRole('heading', { name: 'Step notify' });
    await waitFor(() => {
      expect(heading).toHaveFocus();
    });
    expect(screen.getByRole('combobox', { name: 'Then: connect to' })).toHaveValue(
      'notify_support',
    );
  });

  it('REQ-316: the palette says when the step list is loading or failed', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
        'GET /catalog': () => json(503, { error: { code: 'unavailable', message: 'down' } }),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Add a first step' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    expect(
      await within(dialog).findByText(/Loading the steps|The step list didn't load/),
    ).toBeInTheDocument();
  });

  it('REQ-316: "+" sits on the trigger edge and End pills but not on a loop', async () => {
    renderSignedIn({
      hash: '#/workflows/wf_runaway/builder',
      routes: {
        'GET /workflows/wf_runaway': () => json(200, workflowFor('wf_runaway')),
        'GET /catalog': () => json(200, CATALOG),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('check_order');
    const names = within(canvas)
      .getAllByRole('button', { name: /^Add a step: / })
      .map((b) => b.getAttribute('aria-label'));
    expect(names).toContain('Add a step: Manual trigger to check_order');
    expect(names).toContain('Add a step: done to the end');
    expect(names.some((n) => n?.includes('loops back') === true)).toBe(false);
  });

  it('REQ-316: Ctrl+Y and Cmd+Z work on the canvas, and no shortcut acts from a form field', async () => {
    const { canvas, user } = await openBuilder();
    await select(user, card(canvas, 'notify_support'));
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(within(canvas).queryByText('notify_support')).toBeNull();
    });
    fireEvent.keyDown(card(canvas, 'classify'), { key: 'z', metaKey: true });
    expect(await within(canvas).findByText('notify_support')).toBeInTheDocument();
    fireEvent.keyDown(card(canvas, 'classify'), { key: 'y', ctrlKey: true });
    await waitFor(() => {
      expect(within(canvas).queryByText('notify_support')).toBeNull();
    });
    await select(user, card(canvas, 'classify'));
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Then: connect to' }), {
      key: 'z',
      ctrlKey: true,
    });
    expect(within(canvas).queryByText('notify_support')).toBeNull();
  });

  it('REQ-316: with nothing selected, paste adds the copied steps at the start', async () => {
    const { canvas } = await openBuilder();
    const text = JSON.stringify({
      kind: 'relay.steps',
      version: 1,
      nodes: [{ id: 'hello', type: 'notify', next: null }],
    });
    const paste = createEvent.paste(card(canvas, 'classify'));
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => text } });
    fireEvent(card(canvas, 'classify'), paste);
    expect(await within(canvas).findByText('hello_copy')).toBeInTheDocument();
    expect(
      within(canvas).getByRole('button', { name: 'Add a step: Webhook trigger to hello_copy' }),
    ).toBeInTheDocument();
  });

  it('REQ-327: the builder narrates the workflow and the narration follows each edit', async () => {
    const { canvas, user } = await openBuilder();
    const story = screen.getByRole('region', { name: 'What this workflow does' });
    expect(story).toHaveTextContent('Starts when a webhook arrives.');
    expect(story).toHaveTextContent(
      'route Checks whether classify\'s category is "refund_request".',
    );
    expect(story).toHaveTextContent('A run takes at most 50 steps.');
    await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(dialog).getByRole('radio', { name: /Wait/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    expect(await within(story).findByText('delay')).toBeInTheDocument();
    expect(story).toHaveTextContent('delay Waits (not set).');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(within(story).queryByText('delay')).toBeNull();
    });
  });

  it('REQ-327: the narration shows a hostile step id as capped text on one line', async () => {
    const wf = workflowFor(WF);
    const id = `evil\u202e${'z'.repeat(200)}`;
    const nodes = wf.definition.nodes.map((n) => (n.id === 'notify_support' ? { ...n, id } : n));
    const route = nodes.map((n) => (n.id === 'route' ? { ...n, on_false: id } : n));
    renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        [`GET /workflows/${WF}`]: () =>
          json(200, { ...wf, definition: { ...wf.definition, nodes: route } }),
        'GET /catalog': () => json(200, CATALOG),
      },
    });
    const story = await screen.findByRole('region', { name: 'What this workflow does' });
    const shown = within(story).getByText(/^evil z+…$/);
    expect(shown.textContent).toHaveLength(80);
  });
});
