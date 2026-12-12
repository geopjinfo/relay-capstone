// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  BuilderDraftRequest,
  WorkflowUiRequest,
  type ValidateResponse,
  type WorkflowDefinition,
  type WorkflowUi,
} from '@relay/contract';
import { stepPrint } from '../../src/builder/drafted-steps.js';
import { keptUi, LATE_SAVE_POLL_MS } from '../../src/builder/use-describe.js';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-562: "Describe it" drafts into the builder draft on the server; the editor shows the draft,
// its new cards fade in, and Keep commits it while Discard puts the old definition back.

const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const flags = (profile: string, value: boolean): Response =>
  json(200, {
    profile,
    flags: [
      {
        name: 'NL_COMPILER_ENABLED',
        value,
        source: 'env',
        graded: 'forced_off',
        description: 'compiler',
      },
    ],
  });

const DRAFTED: WorkflowDefinition = {
  ...workflow.definition,
  // The server drew a fresh secret for a workflow with none, and shows it redacted.
  trigger: { ...workflow.definition.trigger, secret: '[Redacted]' },
  entry: 'tell_team',
  nodes: [
    {
      id: 'tell_team',
      type: 'notify',
      params: { channel: 'chat', to: '#support', message: 'New order' },
      next: null,
    },
  ],
};
const UI = {
  schema: 1,
  nodes: {},
  notes: [{ id: 'n1', x: 0, y: 0, w: 100, h: 40, text: 'Owned by support' }],
  groups: [],
};
const described = (revision: number, extra: Record<string, unknown> = {}) => ({
  ...extra,
  draft: {
    definition: DRAFTED,
    ui: UI,
    revision,
    stale: false,
    updated_at: '2026-12-08T10:00:00Z',
  },
  commit_unpublishes: true,
  explanation: 'Tells the support channel about each order.',
  warnings: ['The trigger is now webhook, so its manual settings (priority) were not kept'],
});
const NO_DRAFT = { draft: null, commit_unpublishes: true };

async function openBuilder(routes: Record<string, Responder>, on = true, profile = 'production') {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => flags(profile, on),
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
      [`GET /workflows/${WF}/builder/draft`]: () => json(200, NO_DRAFT),
      ...routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, canvas, user: userEvent.setup() };
}

const callTo = (calls: readonly Recorded[], method: string, path: string) =>
  calls.filter((c) => c.method === method && c.path === path);

async function draftIt(
  user: ReturnType<typeof userEvent.setup>,
  text = 'Tell support about orders',
) {
  await user.type(await screen.findByLabelText('What should this workflow do?'), text);
  await user.click(screen.getByRole('button', { name: 'Draft it' }));
  return screen.findByRole('region', { name: 'Drafted from your description' });
}

describe('describe into a builder draft', () => {
  it('REQ-562: offered only in production with the NL compiler on', async () => {
    const shown = await openBuilder({});
    expect(await screen.findByRole('region', { name: 'Describe it' })).toBeTruthy();
    shown.unmount();
    for (const [on, profile] of [
      [false, 'production'],
      [true, 'development'],
    ] as const) {
      const view = await openBuilder({}, on, profile);
      await waitFor(() => {
        expect(view.calls.some((c) => c.path === '/ops/flags')).toBe(true);
      });
      expect(screen.queryByRole('region', { name: 'Describe it' })).toBeNull();
      view.unmount();
    }
  });

  it('REQ-562: drafts at the open revision, shows the draft with its new cards arriving and the checks', async () => {
    const { calls, canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
    });
    const review = await draftIt(user);
    const compiled = callTo(calls, 'POST', `/workflows/${WF}/builder/draft/compile`);
    expect(compiled).toHaveLength(1);
    expect(compiled[0]?.headers.get('if-match')).toBe('"0"');
    expect(JSON.parse(compiled[0]?.body ?? '{}')).toEqual({
      description: 'Tell support about orders',
    });

    expect(within(review).getByText('Tells the support channel about each order.')).toBeTruthy();
    expect(within(review).getByText(/manual settings \(priority\)/)).toBeTruthy();
    await within(review).findByText('Checks: ready to publish, no problems found.');
    expect(within(review).getByText(/goes back to draft until you publish again/)).toBeTruthy();
    const arrived = canvas.querySelector('[data-id="tell_team"]');
    expect(arrived?.className).toContain('describe-arrive');
    expect(canvas.querySelector('[data-id="refund_gate"]')).toBeNull();
    expect(await axeViolations(review)).toEqual([]);
  });

  it('REQ-328: a describe review marks the steps the description wrote AI drafted', async () => {
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
    });
    expect(within(canvas).queryByText('AI drafted')).toBeNull();
    await draftIt(user);
    const card = await waitFor(() => {
      const found = canvas.querySelector('[data-id="tell_team"]');
      if (!(found instanceof HTMLElement)) throw new Error('no drafted card yet');
      return found;
    });
    expect(within(card).getByText('AI drafted')).toBeTruthy();
    expect(card.getAttribute('aria-label')).toMatch(/, AI drafted/);
  });

  it('REQ-328: the describe review lists the questions the compiler asked', async () => {
    const { user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        json(200, described(1, { questions: ['Which channel should hear about orders?'] })),
    });
    const review = await draftIt(user);
    expect(within(review).getByRole('heading', { name: 'Questions to check' })).toBeTruthy();
    expect(within(review).getByText('Which channel should hear about orders?')).toBeTruthy();
  });

  it('REQ-562: Keep commits the draft at its revision and leaves the drafted steps in place', async () => {
    const committed = { ...workflow, status: 'draft', definition: DRAFTED };
    const { calls, canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(3)),
      [`POST /workflows/${WF}/builder/draft/commit`]: () =>
        json(200, {
          workflow: committed,
          ui: described(3).draft.ui,
          revision: 1,
          updated_at: null,
        }),
    });
    const review = await draftIt(user);
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Drafted from your description' })).toBeNull();
    });
    const commit = callTo(calls, 'POST', `/workflows/${WF}/builder/draft/commit`);
    expect(commit[0]?.headers.get('if-match')).toBe('"3"');
    expect(callTo(calls, 'PUT', `/workflows/${WF}/builder/draft`)).toHaveLength(0);
    expect(canvas.querySelector('[data-id="tell_team"]')).not.toBeNull();
    expect(
      await screen.findByText('Kept. The workflow now has what the editor shows.'),
    ).toBeTruthy();
  });

  it('REQ-562: after Keep the editor stays on the definition it sent, and Undo history is unchanged (D-2984)', async () => {
    // The server's stored copy fills a default the draft did not carry.
    const reshaped: WorkflowDefinition = {
      ...DRAFTED,
      nodes: DRAFTED.nodes.map((n) => ({ ...n, params: { ...n.params, priority: 'normal' } })),
    };
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(3)),
      [`POST /workflows/${WF}/builder/draft/commit`]: () =>
        json(200, {
          workflow: { ...workflow, status: 'draft', definition: reshaped },
          ui: described(3).draft.ui,
          revision: 1,
          updated_at: null,
        }),
    });
    const edit = screen.getByRole('toolbar', { name: 'Edit' });
    await user.click(within(edit).getByRole('button', { name: 'JSON' }));
    const box = (): string => {
      const el = screen.getByRole('textbox', { name: 'Definition JSON' });
      return el instanceof HTMLTextAreaElement ? el.value : '';
    };
    const review = await draftIt(user);
    const sent = box();
    expect(JSON.parse(sent)).toEqual(DRAFTED);
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await screen.findByText('Kept. The workflow now has what the editor shows.');
    expect(box()).toBe(sent);
    // One step back reaches the old definition and no further: Keep added no step of its own.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Nothing to undo.')).toBeTruthy();
  });

  it("REQ-328: Keep stores the review's marks in the layout, so they outlast the visit", async () => {
    const committed = { ...workflow, status: 'draft', definition: DRAFTED };
    const SAVE = `PUT /workflows/${WF}/builder/ui`;
    let stored: WorkflowUi = { schema: 1, nodes: {}, notes: [], groups: [] };
    let revision = 1;
    const { calls, user } = await openBuilder({
      [`GET /workflows/${WF}/builder`]: () =>
        json(200, { workflow, ui: stored, revision, updated_at: null }),
      [SAVE]: (req) => {
        stored = WorkflowUiRequest.parse(JSON.parse(req.body ?? '{}')).ui;
        revision += 1;
        return json(200, { ui: stored, revision, updated_at: '2026-12-08T11:00:00Z' });
      },
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(3)),
      [`POST /workflows/${WF}/builder/draft/commit`]: () =>
        json(200, {
          workflow: committed,
          ui: described(3).draft.ui,
          revision: 1,
          updated_at: null,
        }),
    });
    const tell = DRAFTED.nodes.find((n) => n.id === 'tell_team');
    if (tell === undefined) throw new Error('no tell_team in the draft');
    const review = await draftIt(user);
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await waitFor(
      () => {
        expect(stored.nodes['tell_team']?.drafted).toBe(stepPrint(tell));
      },
      { timeout: 3_000 },
    );
    expect(callTo(calls, 'PUT', `/workflows/${WF}/builder/ui`).length).toBeGreaterThan(0);
  });

  it('REQ-562: Keep after an edit saves the edit into the draft first, then commits the new revision', async () => {
    const committed = { ...workflow, status: 'draft', definition: DRAFTED };
    const { calls, canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
      [`PUT /workflows/${WF}/builder/draft`]: () =>
        json(200, { ...described(2), warnings: undefined }),
      [`POST /workflows/${WF}/builder/draft/commit`]: () =>
        json(200, {
          workflow: committed,
          ui: described(2).draft.ui,
          revision: 1,
          updated_at: null,
        }),
    });
    const review = await draftIt(user);
    // An edit: undo takes the editor back to the old definition, redo to the draft.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await waitFor(() => {
      expect(callTo(calls, 'POST', `/workflows/${WF}/builder/draft/commit`)).toHaveLength(1);
    });
    const put = callTo(calls, 'PUT', `/workflows/${WF}/builder/draft`);
    expect(put[0]?.headers.get('if-match')).toBe('"1"');
    expect(JSON.parse(put[0]?.body ?? '{}')).toMatchObject({
      definition: workflow.definition,
      ui: UI,
    });
    expect(
      callTo(calls, 'POST', `/workflows/${WF}/builder/draft/commit`)[0]?.headers.get('if-match'),
    ).toBe('"2"');
  });

  it('REQ-562: Discard deletes the draft and puts the previous definition back', async () => {
    const { calls, canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    const review = await draftIt(user);
    await user.click(within(review).getByRole('button', { name: 'Discard' }));
    await within(canvas).findByText('refund_gate');
    expect(canvas.querySelector('[data-id="tell_team"]')).toBeNull();
    expect(
      callTo(calls, 'DELETE', `/workflows/${WF}/builder/draft`)[0]?.headers.get('if-match'),
    ).toBe('"1"');
    expect(await screen.findByText('Discarded. The editor shows what it had before.')).toBeTruthy();
  });

  it('REQ-562: a refusal says why and what is missing, and changes nothing', async () => {
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        json(200, {
          refusal: { reason: 'No CRM step exists.', missing_capabilities: ['salesforce update'] },
        }),
    });
    await user.type(await screen.findByLabelText('What should this workflow do?'), 'Update CRM');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    expect(await screen.findByText('Not drafted: No CRM step exists.')).toBeTruthy();
    expect(screen.getByText('Missing: salesforce update.')).toBeTruthy();
    expect(canvas.querySelector('[data-id="refund_gate"]')).not.toBeNull();
  });

  it('REQ-562: publishing waits until the draft is kept or discarded', async () => {
    const { user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
    });
    await draftIt(user);
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    expect(await screen.findByText('Keep or discard the drafted workflow first.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('REQ-562: a draft already open is offered for review without compiling again', async () => {
    const { calls, user } = await openBuilder({
      [`GET /workflows/${WF}/builder/draft`]: () =>
        json(200, { ...described(4), explanation: undefined, warnings: undefined }),
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(5)),
    });
    await user.click(await screen.findByRole('button', { name: 'Review it' }));
    const waiting = await screen.findByRole('region', { name: 'Drafted from your description' });
    expect(
      within(waiting).getByText('A draft saved earlier and not yet kept or discarded.'),
    ).toBeTruthy();
    expect(callTo(calls, 'POST', `/workflows/${WF}/builder/draft/compile`)).toHaveLength(0);
  });

  it('REQ-562: Draft it sends the open draft revision as If-Match', async () => {
    let first = true;
    const { calls, user } = await openBuilder({
      [`GET /workflows/${WF}/builder/draft`]: () => {
        // The panel's first read finds nothing; the read before the compile finds revision 4.
        if (first) {
          first = false;
          return json(200, NO_DRAFT);
        }
        return json(200, described(4));
      },
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(5)),
    });
    await draftIt(user);
    expect(
      callTo(calls, 'POST', `/workflows/${WF}/builder/draft/compile`)[0]?.headers.get('if-match'),
    ).toBe('"4"');
  });

  it('REQ-562: a replayed answer shows when and on which model it was recorded', async () => {
    const { user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        json(200, described(1, { recorded: 'Recorded on openai/gpt-6-luna, 2026-12-01' })),
    });
    const review = await draftIt(user);
    expect(within(review).getByText('Recorded on openai/gpt-6-luna, 2026-12-01')).toBeTruthy();
    expect(document.activeElement).toBe(within(review).getByRole('heading'));
  });

  it('REQ-562: a failed commit after saving an edit retries at the saved revision', async () => {
    const committed = { ...workflow, status: 'draft', definition: workflow.definition };
    let commits = 0;
    const { calls, user, canvas } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
      [`PUT /workflows/${WF}/builder/draft`]: () => json(200, described(2)),
      [`POST /workflows/${WF}/builder/draft/commit`]: () => {
        commits += 1;
        return commits === 1
          ? json(422, { error: { code: 'validation_failed', message: 'not valid', details: [] } })
          : json(200, { workflow: committed, ui: UI, revision: 1, updated_at: null });
      },
    });
    const review = await draftIt(user);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await within(review).findByRole('alert');
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await waitFor(() => {
      expect(commits).toBe(2);
    });
    expect(callTo(calls, 'PUT', `/workflows/${WF}/builder/draft`)).toHaveLength(1);
    const ifMatch = callTo(calls, 'POST', `/workflows/${WF}/builder/draft/commit`).map((c) =>
      c.headers.get('if-match'),
    );
    expect(ifMatch).toEqual(['"2"', '"2"']);
  });

  it('REQ-562: an edit made while the draft compiled is what Discard puts back', async () => {
    let answer: (r: Response) => void = () => undefined;
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    await user.type(await screen.findByLabelText('What should this workflow do?'), 'Tell support');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const support = canvas.querySelector('[data-id="notify_support"]');
    if (!(support instanceof HTMLElement)) throw new Error('no notify_support card');
    support.focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="notify_support"]')).toBeNull();
    });
    answer(json(200, described(1)));
    const review = await screen.findByRole('region', { name: 'Drafted from your description' });
    await user.click(within(review).getByRole('button', { name: 'Discard' }));
    await within(canvas).findByText('refund_gate');
    expect(canvas.querySelector('[data-id="notify_support"]')).toBeNull();
  });

  it("REQ-562: a waiting draft the editor can't show can still be discarded", async () => {
    const foreign = {
      ...described(6),
      draft: { ...described(6).draft, definition: { ...DRAFTED, id: 'wf_other' } },
    };
    const { calls, user } = await openBuilder({
      [`GET /workflows/${WF}/builder/draft`]: () => json(200, foreign),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    await user.click(await screen.findByRole('button', { name: 'Review it' }));
    expect(await screen.findByText(/The draft couldn't be shown/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Discard it' }));
    expect(await screen.findByText('The saved draft was discarded.')).toBeTruthy();
    expect(
      callTo(calls, 'DELETE', `/workflows/${WF}/builder/draft`)[0]?.headers.get('if-match'),
    ).toBe('"6"');
    expect(screen.queryByRole('button', { name: 'Review it' })).toBeNull();
  });

  it('REQ-562: an edited Keep keeps the stored layout of steps the draft lacked', async () => {
    // Placed by hand away from where the canvas would put it, so the place is a stored one.
    const placed: WorkflowUi = {
      schema: 1,
      nodes: { refund_gate: { x: 1234, y: 567 } },
      notes: [],
      groups: [],
    };
    const { calls, canvas, user } = await openBuilder({
      [`GET /workflows/${WF}/builder`]: () =>
        json(200, { workflow, ui: placed, revision: 1, updated_at: null }),
      [`PUT /workflows/${WF}/builder/ui`]: (req) =>
        json(200, {
          ui: WorkflowUiRequest.parse(JSON.parse(req.body ?? '{}')).ui,
          revision: 2,
          updated_at: null,
        }),
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
      [`PUT /workflows/${WF}/builder/draft`]: () => json(200, described(2)),
      [`POST /workflows/${WF}/builder/draft/commit`]: () =>
        json(200, { workflow, ui: placed, revision: 3, updated_at: null }),
    });
    const review = await draftIt(user);
    // The edit brings back refund_gate, which the draft and its layout don't have.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await waitFor(() => {
      expect(callTo(calls, 'POST', `/workflows/${WF}/builder/draft/commit`)).toHaveLength(1);
    });
    const put = BuilderDraftRequest.parse(
      JSON.parse(callTo(calls, 'PUT', `/workflows/${WF}/builder/draft`)[0]?.body ?? '{}'),
    ).ui;
    expect(put.nodes['refund_gate']).toMatchObject({ x: 1234, y: 567 });
    expect(put.notes).toEqual(UI.notes);
  });

  it('REQ-562: after Discard, undo never goes back to the drafted definition', async () => {
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    const review = await draftIt(user);
    await user.click(within(review).getByRole('button', { name: 'Discard' }));
    await within(canvas).findByText('refund_gate');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Nothing to undo.')).toBeTruthy();
    expect(canvas.querySelector('[data-id="tell_team"]')).toBeNull();
    expect(canvas.querySelector('[data-id="refund_gate"]')).not.toBeNull();
  });

  it('REQ-562: an edit in the same batch the draft lands is what Discard returns to, once', async () => {
    let answer: (r: Response) => void = () => undefined;
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    await user.type(await screen.findByLabelText('What should this workflow do?'), 'Tell support');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const support = canvas.querySelector('[data-id="notify_support"]');
    if (!(support instanceof HTMLElement)) throw new Error('no notify_support card');
    support.focus();
    await user.keyboard('{Enter}');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete step' }));
      answer(json(200, described(1)));
      await Promise.resolve();
    });
    const review = await screen.findByRole('region', { name: 'Drafted from your description' });
    await user.click(within(review).getByRole('button', { name: 'Discard' }));
    await within(canvas).findByText('refund_gate');
    expect(canvas.querySelector('[data-id="notify_support"]')).toBeNull();
    // One undo takes the edit back, a second finds nothing: no draft state and no duplicate step.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="notify_support"]')).not.toBeNull();
    });
    expect(canvas.querySelector('[data-id="tell_team"]')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Nothing to undo.')).toBeTruthy();
    expect(canvas.querySelector('[data-id="tell_team"]')).toBeNull();
  });

  it("REQ-562: after Keep, a later Discard doesn't restore the first draft's history", async () => {
    const committed = { ...workflow, status: 'draft', definition: DRAFTED };
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
      [`POST /workflows/${WF}/builder/draft/commit`]: () =>
        json(200, { workflow: committed, ui: UI, revision: 1, updated_at: null }),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    const first = await draftIt(user);
    await user.click(within(first).getByRole('button', { name: 'Keep' }));
    await screen.findByText('Kept. The workflow now has what the editor shows.');
    const second = await draftIt(user, ' and again');
    await user.click(within(second).getByRole('button', { name: 'Discard' }));
    await screen.findByText('Discarded. The editor shows what it had before.');
    // The kept draft stays the editor's definition; undo steps back through it to the original.
    expect(canvas.querySelector('[data-id="tell_team"]')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Nothing to undo.')).toBeTruthy();
  });

  it('REQ-562: after Discard, undo and redo never reach a draft state', async () => {
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    const review = await draftIt(user);
    await user.click(within(review).getByRole('button', { name: 'Discard' }));
    await within(canvas).findByText('refund_gate');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.click(screen.getByRole('button', { name: 'Redo' }));
    expect(await screen.findByText('Nothing to redo.')).toBeTruthy();
    expect(canvas.querySelector('[data-id="tell_team"]')).toBeNull();
  });

  it('REQ-562: undo then redo right after a draft arrives does not replay its fade-in', async () => {
    const { canvas, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () => json(200, described(1)),
    });
    await draftIt(user);
    expect(canvas.querySelector('[data-id="tell_team"]')?.className).toContain('describe-arrive');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await within(canvas).findByText('refund_gate');
    await user.click(screen.getByRole('button', { name: 'Redo' }));
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="tell_team"]')).not.toBeNull();
    });
    expect(canvas.querySelector('[data-id="tell_team"]')?.className).not.toContain(
      'describe-arrive',
    );
  });

  it('REQ-562: while a draft waits, the panel offers Review it and not Draft it', async () => {
    const { user } = await openBuilder({
      [`GET /workflows/${WF}/builder/draft`]: () => json(200, described(4)),
      [`DELETE /workflows/${WF}/builder/draft`]: () => new Response(null, { status: 204 }),
    });
    await screen.findByRole('button', { name: 'Review it' });
    expect(screen.queryByRole('button', { name: 'Draft it' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Discard it' }));
    expect(await screen.findByRole('button', { name: 'Draft it' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Review it' })).toBeNull();
  });

  it('REQ-562: reviewing a waiting draft says it was saved earlier, not just drafted', async () => {
    const { user } = await openBuilder({
      [`GET /workflows/${WF}/builder/draft`]: () => json(200, described(4)),
    });
    await user.click(await screen.findByRole('button', { name: 'Review it' }));
    expect(
      await screen.findByText('Showing the draft saved earlier, 1 step. Keep or discard it.'),
    ).toBeTruthy();
    expect(screen.queryByText(/from your description\. Keep or discard it\./)).toBeNull();
  });

  it('REQ-562: a draft the server saved after the request failed is offered without a reload', async () => {
    let saved = false;
    const { user } = await openBuilder({
      [`GET /workflows/${WF}/builder/draft`]: () => json(200, saved ? described(1) : NO_DRAFT),
      [`POST /workflows/${WF}/builder/draft/compile`]: () => {
        // The save lands, but the answer never reaches the page.
        saved = true;
        return json(504, { error: { code: 'timeout', message: 'The gateway timed out' } });
      },
    });
    await user.type(await screen.findByLabelText('What should this workflow do?'), 'Tell support');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    expect(await screen.findByRole('button', { name: 'Review it' })).toBeTruthy();
  });

  it('REQ-562: a draft arriving while focus is elsewhere leaves focus where it is', async () => {
    let answer: (r: Response) => void = () => undefined;
    const { user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    await user.type(await screen.findByLabelText('What should this workflow do?'), 'Tell support');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const undo = screen.getByRole('button', { name: 'Undo' });
    undo.focus();
    answer(json(200, described(1)));
    await screen.findByRole('region', { name: 'Drafted from your description' });
    expect(document.activeElement).toBe(undo);
  });

  it("REQ-562: Keep's layout takes the draft's entry for every step it has and the editor's only for the rest", () => {
    const draftUi: WorkflowUi = {
      schema: 1,
      nodes: { tell_team: { x: 10, y: 20 } },
      notes: UI.notes,
      groups: [],
    };
    const editorUi: WorkflowUi = {
      schema: 1,
      nodes: { tell_team: { x: 900, y: 900 }, refund_gate: { x: 1234, y: 567 } },
      notes: [],
      groups: [],
    };
    const ui = keptUi(draftUi, editorUi);
    expect(ui.nodes).toEqual({ tell_team: { x: 10, y: 20 }, refund_gate: { x: 1234, y: 567 } });
    expect(ui.notes).toEqual(UI.notes);
    // Neither input changes: the review keeps the draft's layout for a retry.
    expect(draftUi.nodes).toEqual({ tell_team: { x: 10, y: 20 } });
  });

  it('REQ-562: a draft the server saves after its request already failed is still offered (#1345)', async () => {
    let saved = false;
    const { user } = await openBuilder({
      [`GET /workflows/${WF}/builder/draft`]: () => json(200, saved ? described(1) : NO_DRAFT),
      // The gateway gives up first; the api saves the draft later.
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        json(504, { error: { code: 'timeout', message: 'The gateway timed out' } }),
    });
    await user.type(await screen.findByLabelText('What should this workflow do?'), 'Tell support');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    await screen.findByText(/The gateway timed out/);
    saved = true;
    expect(
      await screen.findByRole('button', { name: 'Review it' }, { timeout: LATE_SAVE_POLL_MS * 3 }),
    ).toBeTruthy();
  }, 20_000);

  it('REQ-562: a describe the api refused outright reads the draft once, not again and again (#1345)', async () => {
    const { calls, user } = await openBuilder({
      [`POST /workflows/${WF}/builder/draft/compile`]: () =>
        json(422, { error: { code: 'validation_failed', message: 'Too long' } }),
    });
    await user.type(await screen.findByLabelText('What should this workflow do?'), 'Tell support');
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    await screen.findByText(/Too long/);
    const reads = () => callTo(calls, 'GET', `/workflows/${WF}/builder/draft`).length;
    await waitFor(() => {
      expect(reads()).toBeGreaterThan(0);
    });
    const after = reads();
    await new Promise((done) => setTimeout(done, LATE_SAVE_POLL_MS * 1.5));
    expect(reads()).toBe(after);
  }, 20_000);
});
