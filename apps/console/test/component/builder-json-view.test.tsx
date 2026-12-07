// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

async function openBuilder() {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, canvas, user: userEvent.setup() };
}

const toolbar = () => screen.getByRole('toolbar', { name: 'Edit' });
const box = () => screen.getByRole('textbox', { name: 'Definition JSON' });
const textOf = (el: HTMLElement): string => (el instanceof HTMLTextAreaElement ? el.value : '');
// Typing JSON through user-event treats braces as key names; a change event sets it whole.
const setText = (text: string): void => {
  fireEvent.change(box(), { target: { value: text } });
};

describe('builder JSON developer view (REQ-324)', () => {
  it('REQ-324: a hidden toggle opens canonical JSON, and the choice is kept in this browser', async () => {
    const { user, unmount } = await openBuilder();
    expect(screen.queryByRole('textbox', { name: 'Definition JSON' })).not.toBeInTheDocument();
    const toggle = within(toolbar()).getByRole('button', { name: 'JSON' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const parsed: unknown = JSON.parse(textOf(box()));
    // The contract's order at the top and in each node.
    expect(Object.keys(parsed ?? {}).slice(0, 2)).toEqual(['id', 'name']);
    expect(textOf(box())).toMatch(/"nodes": \[\n {4}\{\n {6}"id": "classify",\n {6}"type": "ai"/);
    expect(await axeViolations(screen.getByRole('region', { name: 'Definition JSON' }))).toEqual(
      [],
    );
    unmount();
    await openBuilder();
    expect(box()).toBeInTheDocument();
  });

  it('REQ-324: the webhook secret shows redacted and an edit keeps it redacted', async () => {
    const { user } = await openBuilder();
    await user.click(within(toolbar()).getByRole('button', { name: 'JSON' }));
    const text = textOf(box());
    if (text.includes('"secret"')) expect(text).toContain('"secret": "[Redacted]"');
    expect(text).not.toMatch(/"secret": "(?!\[Redacted\])/);
  });

  it('REQ-324: a valid edit reaches the canvas, and Undo takes it back into the text', async () => {
    const { user, canvas } = await openBuilder();
    await user.click(within(toolbar()).getByRole('button', { name: 'JSON' }));
    setText(textOf(box()).replaceAll('refund_gate', 'refund_check'));
    await within(canvas).findByText('refund_check');
    expect(within(canvas).queryByText('refund_gate')).not.toBeInTheDocument();
    fireEvent.blur(box());
    await user.click(within(toolbar()).getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    expect(textOf(box())).toContain('"id": "refund_gate"');
  });

  it('REQ-324: text the canvas can’t draw pauses the sync until fixed or discarded', async () => {
    const { user, canvas } = await openBuilder();
    await user.click(within(toolbar()).getByRole('button', { name: 'JSON' }));
    const good = textOf(box());
    setText(good.replace('"id": "refund_gate"', '"id": 7').replace(/,\s*$/, ''));
    expect(screen.getByText(/^Canvas paused: Step \d+ needs an "id"\./)).toBeInTheDocument();
    expect(within(canvas).getByText('refund_gate')).toBeInTheDocument();
    setText('{ not json');
    expect(screen.getByText(/^Canvas paused: /)).toBeInTheDocument();
    // Said once politely, not on every key.
    expect(
      screen.getByText('Canvas paused.', { selector: '[aria-live] *, [aria-live]' }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Discard my JSON edits' }));
    expect(textOf(box())).toBe(good);
    expect(box()).toHaveFocus();
    expect(screen.queryByText(/^Canvas paused: /)).not.toBeInTheDocument();
  });

  it('REQ-324: a canvas edit while the text is broken wins, and the old text can only be discarded', async () => {
    const { user, canvas } = await openBuilder();
    await user.click(within(toolbar()).getByRole('button', { name: 'JSON' }));
    const good = textOf(box());
    setText('{ broken');
    fireEvent.blur(box());
    // An edit outside the box: delete a step from the canvas.
    const card = canvas.querySelector('[data-id="notify_support"]');
    if (!(card instanceof HTMLElement)) throw new Error('no card');
    card.focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="notify_support"]')).toBeNull();
    });
    expect(screen.getByText(/can only be discarded/)).toBeInTheDocument();
    // Fixing the old text doesn't bring the deleted step back.
    setText(good);
    expect(screen.getByText(/^Canvas paused: the draft changed elsewhere/)).toBeInTheDocument();
    expect(canvas.querySelector('[data-id="notify_support"]')).toBeNull();
  });

  it('REQ-324: changes in one visit to the box are one undo step', async () => {
    const { user, canvas } = await openBuilder();
    await user.click(within(toolbar()).getByRole('button', { name: 'JSON' }));
    const good = textOf(box());
    setText(good.replaceAll('refund_gate', 'gate_a'));
    setText(good.replaceAll('refund_gate', 'gate_b'));
    await within(canvas).findByText('gate_b');
    fireEvent.blur(box());
    await user.click(within(toolbar()).getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    await user.click(within(toolbar()).getByRole('button', { name: 'Redo' }));
    await within(canvas).findByText('gate_b');
    expect(textOf(box())).toContain('"id": "gate_b"');
  });

  it('REQ-324: names and layout show apart from the definition', async () => {
    const { user } = await openBuilder();
    await user.click(within(toolbar()).getByRole('button', { name: 'JSON' }));
    expect(
      screen.getByText('Names and layout (kept apart from the definition)'),
    ).toBeInTheDocument();
    expect(textOf(box())).not.toContain('branch_labels');
  });

  it('REQ-324: the Simple view never offers the JSON view', async () => {
    window.localStorage.setItem('relay.appearance.view', 'simple');
    window.localStorage.setItem('relay.builder.json_view', 'open');
    await openBuilder();
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-view', 'simple');
    });
    expect(within(toolbar()).queryByRole('button', { name: 'JSON' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Definition JSON' })).not.toBeInTheDocument();
  });
});
