// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ValidateResponse, WorkflowDefinition } from '@relay/contract';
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
const described = (revision: number) => ({
  draft: {
    definition: DRAFTED,
    ui: { schema: 1, nodes: {}, notes: [], groups: [] },
    revision,
    stale: false,
    updated_at: '2026-12-08T10:00:00Z',
  },
  commit_unpublishes: true,
  explanation: 'Tells the support channel about each order.',
  warnings: ['The trigger is now webhook, so its manual settings (priority) were not kept'],
});
const NO_DRAFT = { draft: null, commit_unpublishes: true };

async function openBuilder(routes: Record<string, Responder>, on = true) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => flags('production', on),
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
    await openBuilder({}, false);
    expect(screen.queryByRole('region', { name: 'Describe it' })).toBeNull();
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
    expect(await screen.findByText('Kept. The workflow now has the drafted steps.')).toBeTruthy();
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
    expect(JSON.parse(put[0]?.body ?? '{}')).toMatchObject({ definition: workflow.definition });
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
});
