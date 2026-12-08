// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMPILE_DESCRIPTION_MAX,
  WorkflowUiRequest,
  type CatalogNode,
  type WorkflowUi,
  type TemplateSummary,
  type ValidateResponse,
} from '@relay/contract';
import { dropHandoff, stepPrint } from '../../src/builder/drafted-steps.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

// REQ-328: a description becomes a new, unpublished workflow, opened in the builder with the
// compiler's words and "AI drafted" marks; a refusal offers templates that come close.

const WF = 'wf_support_triage';
const drafted = { ...workflowFor(WF), status: 'draft' as const, published_at: null };
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };

const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});
const flags = (profile: string, compiler: boolean, templates = true): Response =>
  json(200, {
    profile,
    flags: [flag('NL_COMPILER_ENABLED', compiler), flag('RELAY_TEMPLATES', templates)],
  });

const summary = (
  id: string,
  name: string,
  description: string,
  steps: string[],
): TemplateSummary => ({
  id,
  name,
  description,
  why: null,
  showcase: null,
  trigger_type: 'webhook',
  step_count: steps.length,
  step_types: steps,
  fields: [],
  samples: [],
});
const TEMPLATES = [
  summary('wf_refund', 'Refund with approval', 'Refunds an order after a person approves', [
    'approval',
    'order_action',
  ]),
  summary('wf_alert', 'Order alerts', 'Tells the team about each new order', ['notify']),
  summary('wf_quiet', 'Nightly report', 'Sums yesterday', ['delay']),
];

const COMPILED = {
  draft: drafted,
  recorded: 'Recorded on gpt-test, 2026-12-01',
  explanation: 'Triages each support ticket and asks a person before refunds.',
  warnings: ['Assumed refunds over $100 need an approval'],
};
const REFUSED = {
  refusal: {
    reason: 'The catalog has no step that renders PDF invoices.',
    missing_capabilities: ['render PDF invoices'],
  },
  recorded: 'Recorded on gpt-test, 2026-12-01',
};

function open(
  routes: Record<string, Responder>,
  compiler = true,
  profile = 'production',
  templates = true,
) {
  const view = renderSignedIn({
    hash: '#/describe',
    routes: {
      'GET /ops/flags': () => flags(profile, compiler, templates),
      'GET /templates': () => json(200, { templates: TEMPLATES }),
      [`GET /workflows/${WF}`]: () => json(200, drafted),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
      [`GET /workflows/${WF}/builder/draft`]: () =>
        json(200, { draft: null, commit_unpublishes: false }),
      ...routes,
    },
  });
  return { ...view, user: userEvent.setup() };
}

afterEach(() => {
  dropHandoff(WF);
});

const notify: CatalogNode = {
  type: 'notify',
  source: 'pack',
  description: null,
  side_effect: true,
  requires_approval: false,
  branches: [],
  params_schema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: true,
  },
  templatable: [],
  output_schema: null,
  output_schema_param: null,
  ui: {
    name: 'Send a message',
    description: 'Send a message.',
    icon: 'box',
    category: 'app',
    fields: { message: { label: 'Message', widget: 'textarea' } },
  },
};

function card(root: ParentNode, id: string): HTMLElement {
  const found = [...root.querySelectorAll<HTMLElement>('.react-flow__node')].find(
    (n) => n.dataset['id'] === id && n.getAttribute('tabindex') !== null,
  );
  if (found === undefined) throw new Error(`no card ${id}`);
  return found;
}

const field = () => screen.findByLabelText('What should the workflow do?');
const writes = (calls: readonly Recorded[]) =>
  calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');

describe('start from plain English', () => {
  it('REQ-328: offered from Workflows only in production with the NL compiler on', async () => {
    const on = renderSignedIn({
      hash: '#/workflows',
      routes: {
        'GET /ops/flags': () => flags('production', true),
        'GET /workflows': () => json(200, { workflows: [], next_cursor: null }),
      },
    });
    const link = await screen.findByRole('link', { name: 'Start from plain English' });
    expect(link.getAttribute('href')).toBe('#/describe');
    on.unmount();

    for (const [compiler, profile] of [
      [false, 'production'],
      [true, 'graded'],
    ] as const) {
      const view = open({}, compiler, profile);
      await screen.findByText(/Drafting from a description is off/);
      expect(screen.queryByLabelText('What should the workflow do?')).toBeNull();
      view.unmount();
    }
  });

  it('REQ-328: drafts once, opens the new workflow in the builder with its note and marks, and never publishes', async () => {
    const { calls, user } = open({ 'POST /workflows/compile': () => json(201, COMPILED) });
    await pageHeading('Start from plain English');
    await user.type(await field(), '  Triage tickets and refund after approval  ');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));

    const note = await screen.findByRole('region', { name: 'Drafted from your description' });
    await waitFor(() => {
      expect(window.location.hash).toBe(`#/workflows/${WF}/builder`);
    });
    const compiled = calls.filter((c) => c.method === 'POST' && c.path === '/workflows/compile');
    expect(compiled).toHaveLength(1);
    expect(JSON.parse(compiled[0]?.body ?? '{}')).toEqual({
      description: 'Triage tickets and refund after approval',
    });
    expect(within(note).getByText(COMPILED.explanation)).toBeTruthy();
    expect(within(note).getByRole('heading', { name: 'What it assumed' })).toBeTruthy();
    expect(within(note).getByText(COMPILED.warnings[0] ?? '')).toBeTruthy();
    expect(
      within(note).getByText(/Not published\. Nothing runs until you publish it/),
    ).toBeTruthy();
    expect(within(note).getByText(COMPILED.recorded)).toBeTruthy();

    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    const marks = within(canvas).getAllByText('AI drafted');
    expect(marks).toHaveLength(drafted.definition.nodes.length);
    expect(canvas.querySelector('[data-id="refund_gate"]')?.getAttribute('aria-label')).toMatch(
      /, AI drafted/,
    );
    // The only write is the compile: nothing published, saved or committed. This fixture has no
    // stored layout, so no layout save either; part three's test below covers that path.
    expect(writes(calls).map((c) => `${c.method} ${c.path}`)).toEqual(['POST /workflows/compile']);
    expect(await axeViolations(note)).toEqual([]);
  });

  it('REQ-328: Got it closes the note and keeps the marks; the next visit shows no note', async () => {
    const { user, unmount } = open({ 'POST /workflows/compile': () => json(201, COMPILED) });
    await user.type(await field(), 'Triage tickets');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const note = await screen.findByRole('region', { name: 'Drafted from your description' });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    await user.click(within(note).getByRole('button', { name: 'Got it' }));
    expect(screen.queryByRole('region', { name: 'Drafted from your description' })).toBeNull();
    expect(within(canvas).getAllByText('AI drafted').length).toBeGreaterThan(0);
    unmount();

    renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        'GET /ops/flags': () => flags('production', true),
        [`GET /workflows/${WF}`]: () => json(200, drafted),
        'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
        'POST /workflows/validate': () => json(200, CLEAN),
        [`GET /workflows/${WF}/builder/draft`]: () =>
          json(200, { draft: null, commit_unpublishes: false }),
      },
    });
    const again = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(again).findByText('refund_gate');
    expect(screen.queryByRole('region', { name: 'Drafted from your description' })).toBeNull();
    expect(within(again).queryByText('AI drafted')).toBeNull();
  });

  it('REQ-328: a refusal shows why, what is missing and the templates that come close, and creates nothing', async () => {
    const { calls, user } = open({ 'POST /workflows/compile': () => json(200, REFUSED) });
    await user.type(await field(), 'Refund each order with a PDF invoice once approved');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));

    const card = await screen.findByRole('region', { name: "Relay can't build this one" });
    await waitFor(() => {
      expect(document.activeElement).toBe(within(card).getByRole('heading', { level: 2 }));
    });
    expect(within(card).getByText(REFUSED.refusal.reason)).toBeTruthy();
    expect(within(card).getByText('Missing: render PDF invoices.')).toBeTruthy();
    expect(within(card).getByText(REFUSED.recorded)).toBeTruthy();
    await within(card).findByRole('heading', { name: 'Templates that come close' });
    const links = within(within(card).getByRole('list')).getAllByRole('link');
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Refund with approval', '#/templates/wf_refund/use'],
      ['Order alerts', '#/templates/wf_alert/use'],
    ]);
    expect(window.location.hash).toBe('#/describe');
    expect(writes(calls)).toHaveLength(1);
    expect(await axeViolations(card)).toEqual([]);
  });

  it('REQ-328: with templates off a refusal suggests changing the description and reads no templates', async () => {
    const { calls, user } = open(
      { 'POST /workflows/compile': () => json(200, REFUSED) },
      true,
      'production',
      false,
    );
    await user.type(await field(), 'Render invoices');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const card = await screen.findByRole('region', { name: "Relay can't build this one" });
    expect(within(card).getByText('Change the description and try again.')).toBeTruthy();
    expect(calls.some((c) => c.path === '/templates')).toBe(false);
  });

  it('REQ-328: an empty description sends nothing, and a failed compile keeps the text', async () => {
    const { calls, user } = open({
      'POST /workflows/compile': () =>
        apiError(502, 'compile_upstream_failed', 'The model call failed.'),
    });
    await user.click(await screen.findByRole('button', { name: 'Draft it' }));
    expect(await screen.findByText('Write what the workflow should do first.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);

    await user.type(await field(), 'Triage tickets');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    expect(await screen.findByText(/The model call failed/)).toBeTruthy();
    expect(await field()).toHaveValue('Triage tickets');
    expect(screen.getByText(/the draft may still have been made/)).toBeTruthy();
    expect((await field()).getAttribute('maxlength')).toBe(String(COMPILE_DESCRIPTION_MAX));
    expect(window.location.hash).toBe('#/describe');
  });
  it('REQ-328: without Got it, leaving the builder and coming back shows no note and no marks', async () => {
    const { user } = open({ 'POST /workflows/compile': () => json(201, COMPILED) });
    await user.type(await field(), 'Triage tickets');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    await screen.findByRole('region', { name: 'Drafted from your description' });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findAllByText('AI drafted');

    act(() => {
      window.location.hash = '#/describe';
    });
    await pageHeading('Start from plain English');
    act(() => {
      window.location.hash = `#/workflows/${WF}/builder`;
    });
    const again = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(again).findByText('refund_gate');
    expect(screen.queryByRole('region', { name: 'Drafted from your description' })).toBeNull();
    expect(within(again).queryByText('AI drafted')).toBeNull();
  });

  it('REQ-328: editing a step removes its mark without moving a card placed by hand, and undo brings the mark back', async () => {
    const { user } = open({
      'POST /workflows/compile': () => json(201, COMPILED),
      'GET /catalog': () => json(200, { nodes: [notify], triggers: [] }),
    });
    await user.type(await field(), 'Triage tickets');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    const moved = card(canvas, 'notify_support');
    await waitFor(() => {
      expect(moved.style.transform).not.toBe('');
    });
    expect(within(moved).getByText('AI drafted')).toBeTruthy();
    const home = moved.style.transform;
    act(() => {
      moved.focus();
    });
    fireEvent.keyDown(moved, { key: 'Enter' });
    fireEvent.keyDown(moved, { key: 'ArrowDown', shiftKey: true });
    await waitFor(() => {
      expect(card(canvas, 'notify_support').style.transform).not.toBe(home);
    });
    const placed = card(canvas, 'notify_support').style.transform;

    await user.type(await screen.findByRole('textbox', { name: /^Message/ }), ' Thanks.');
    await waitFor(() => {
      expect(within(card(canvas, 'notify_support')).queryByText('AI drafted')).toBeNull();
    });
    expect(card(canvas, 'notify_support').getAttribute('aria-label')).not.toMatch(/AI drafted/);
    expect(card(canvas, 'notify_support').style.transform).toBe(placed);
    expect(within(card(canvas, 'refund_gate')).getByText('AI drafted')).toBeTruthy();

    // Typing is one history entry per pause; undo until the step is back to what was drafted.
    const undo = screen.getByRole('button', { name: 'Undo' });
    await waitFor(async () => {
      if (within(card(canvas, 'notify_support')).queryByText('AI drafted') === null) {
        await user.click(undo);
      }
      expect(within(card(canvas, 'notify_support')).getByText('AI drafted')).toBeTruthy();
    });
    expect(card(canvas, 'notify_support').getAttribute('aria-label')).toMatch(/, AI drafted/);
    expect(card(canvas, 'notify_support').style.transform).toBe(placed);
  });

  it('REQ-328: a draft that arrives after the person has left the page does not pull them back', async () => {
    let answer: (r: Response) => void = () => undefined;
    const late = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const { calls, user } = open({ 'POST /workflows/compile': () => late });
    await user.type(await field(), 'Triage tickets');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/workflows/compile')).toBe(true);
    });
    act(() => {
      window.location.hash = '#/approvals';
    });
    await pageHeading('Approvals');
    await act(async () => {
      answer(json(201, COMPILED));
      await late;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(window.location.hash).toBe('#/approvals');
  });

  it('REQ-328: questions the compiler asked show in the note, and none shows no list', async () => {
    const asked = { ...COMPILED, questions: ['Who approves refunds?', 'Over what amount?'] };
    const { user, unmount } = open({ 'POST /workflows/compile': () => json(201, asked) });
    await user.type(await field(), 'Triage tickets');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const note = await screen.findByRole('region', { name: 'Drafted from your description' });
    expect(within(note).getByRole('heading', { name: 'Questions to check' })).toBeTruthy();
    const items = within(note)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual(expect.arrayContaining(asked.questions));
    expect(await axeViolations(note)).toEqual([]);
    unmount();
    dropHandoff(WF);

    const again = open({ 'POST /workflows/compile': () => json(201, COMPILED) });
    await again.user.type(await field(), 'Triage tickets');
    await again.user.click(screen.getByRole('button', { name: 'Draft it' }));
    const plain = await screen.findByRole('region', { name: 'Drafted from your description' });
    expect(within(plain).queryByRole('heading', { name: 'Questions to check' })).toBeNull();
  });

  it('REQ-328: in production the marks are saved in the layout and a later visit still shows them, without the note', async () => {
    const EMPTY: WorkflowUi = { schema: 1, nodes: {}, notes: [], groups: [] };
    const SAVE = `PUT /workflows/${WF}/builder/ui`;
    let stored = EMPTY;
    const sidecar: Record<string, Responder> = {
      [`GET /workflows/${WF}/builder`]: () =>
        json(200, { workflow: drafted, ui: stored, revision: 1, updated_at: null }),
      [SAVE]: (req) => {
        stored = WorkflowUiRequest.parse(JSON.parse(req.body ?? '{}')).ui;
        return json(200, { ui: stored, revision: 2, updated_at: '2026-12-08T11:00:00Z' });
      },
    };
    const { user, calls, unmount } = open({
      'POST /workflows/compile': () => json(201, COMPILED),
      ...sidecar,
    });
    await user.type(await field(), 'Triage tickets');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findAllByText('AI drafted');
    await waitFor(
      () => {
        expect(calls.filter((c) => `${c.method} ${c.path}` === SAVE)).toHaveLength(1);
      },
      { timeout: 3_000 },
    );
    for (const step of drafted.definition.nodes)
      expect(stored.nodes[step.id]?.drafted).toBe(stepPrint(step));
    unmount();

    renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        'GET /ops/flags': () => flags('production', true),
        [`GET /workflows/${WF}`]: () => json(200, drafted),
        'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
        'POST /workflows/validate': () => json(200, CLEAN),
        [`GET /workflows/${WF}/builder/draft`]: () =>
          json(200, { draft: null, commit_unpublishes: false }),
        ...sidecar,
      },
    });
    const again = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(again).findByText('refund_gate');
    expect(await within(again).findAllByText('AI drafted')).toHaveLength(
      drafted.definition.nodes.length,
    );
    expect(screen.queryByRole('region', { name: 'Drafted from your description' })).toBeNull();
  });
});
