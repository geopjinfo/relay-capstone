// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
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
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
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
    await user.click(screen.getByRole('button', { name: 'Set as entry' }));
    expect(status()).toHaveTextContent('The trigger now starts at notify_support.');
    expect(screen.getByRole('button', { name: 'Set as entry' })).toBeDisabled();
  });

  it('REQ-316: Shift+click adds steps to the selection, which delete together', async () => {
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
});
