// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  WorkflowDefinition,
  type CatalogNode,
  type FlagName,
  type ValidateResponse,
} from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

// REQ-416 part four: the builder's route picker on AI steps, the default route for new ones,
// and routes dropped with the steps they belong to.

const WF = 'wf_support_triage';
const ON: FlagName[] = ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS'];
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const at = '2026-12-01T00:00:00.000Z';
const route = (alias: string, retired = false) => ({
  alias,
  version: 1,
  steps: [],
  retired,
  createdAt: at,
});

function flags(profile: 'production' | 'graded', on: readonly FlagName[]) {
  return () =>
    json(200, {
      profile,
      flags: on.map((name) => ({
        name,
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: name,
      })),
    });
}

const aiEntry: CatalogNode = {
  type: 'ai',
  source: 'pack',
  description: null,
  side_effect: false,
  requires_approval: false,
  branches: [],
  params_schema: { type: 'object', properties: {}, additionalProperties: true },
  templatable: [],
  output_schema: null,
  output_schema_param: null,
  ui: { name: 'Ask AI', description: '.', icon: 'box', category: 'app', fields: {} },
};

async function openBuilder(extra: Record<string, Responder> = {}, base = workflowFor(WF)) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': flags('production', ON),
      [`GET /workflows/${WF}`]: () => json(200, base),
      'GET /catalog': () => json(200, { nodes: [aiEntry], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
      'GET /ai/routes': () => json(200, [route('fast'), route('smart'), route('old', true)]),
      'GET /ai/default-route': () => json(200, { route: 'smart', version: 1 }),
      ...extra,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, canvas, user: userEvent.setup() };
}

const latest = (calls: Recorded[]): WorkflowDefinition => {
  const last = calls.filter((c) => c.path === '/workflows/validate').at(-1);
  if (last?.body == null) throw new Error('no check yet');
  return WorkflowDefinition.parse(JSON.parse(last.body));
};

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

async function select(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  target.focus();
  await user.keyboard('{Enter}');
}

describe('AI step routes in the builder (REQ-416 part four)', () => {
  it('REQ-416: an AI step picks a live route and back, and the draft carries ai_routes', async () => {
    const { canvas, user, calls } = await openBuilder();
    await select(user, card(canvas, 'classify'));
    const picker = await screen.findByRole('combobox', { name: 'Route' });
    expect(picker).toHaveValue('');
    await waitFor(() => {
      expect(
        within(picker)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(["Worker's model", 'fast', 'smart']);
    });
    await user.selectOptions(picker, 'fast');
    expect(screen.getByRole('status')).toHaveTextContent('classify now calls fast.');
    await waitFor(() => {
      expect(latest(calls).ai_routes).toEqual({ classify: 'fast' });
    });
    await user.selectOptions(picker, 'smart');
    await waitFor(() => {
      expect(latest(calls).ai_routes).toEqual({ classify: 'smart' });
    });
    // Back to the saved definition, whose check is already cached, so no new call to read.
    await user.selectOptions(picker, "Worker's model");
    expect(picker).toHaveValue('');
    expect(screen.getByRole('status')).toHaveTextContent("classify now uses the worker's model.");
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-416: a new AI step starts on the workspace default route', async () => {
    const { canvas, user, calls } = await openBuilder();
    // The default loads with the routes; wait for it so the insert below can use it.
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ai/default-route')).toBe(true);
    });
    await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(dialog).getByRole('radio', { name: /Ask AI/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    await waitFor(() => {
      const draft = latest(calls);
      const added = draft.nodes.filter((n) => n.type === 'ai' && n.id !== 'classify');
      expect(added).toHaveLength(1);
      expect(draft.ai_routes).toEqual({ [added[0]?.id ?? '']: 'smart' });
    });
    expect(await screen.findByRole('combobox', { name: 'Route' })).toHaveValue('smart');
  });

  it('REQ-416: a retired route the draft holds stays listed with a warning', async () => {
    const base = workflowFor(WF);
    const { canvas, user } = await openBuilder(
      {},
      { ...base, definition: { ...base.definition, ai_routes: { classify: 'old' } } },
    );
    await select(user, card(canvas, 'classify'));
    const picker = await screen.findByRole('combobox', { name: 'Route' });
    expect(picker).toHaveValue('old');
    expect(await within(picker).findByRole('option', { name: 'old (retired)' })).toBeVisible();
    expect(
      screen.getByText('old is retired: runs that reach this step will fail. Pick another route.'),
    ).toBeVisible();
  });

  it('REQ-416: a route the workspace no longer has is marked not found', async () => {
    const base = workflowFor(WF);
    const { canvas, user } = await openBuilder(
      {},
      { ...base, definition: { ...base.definition, ai_routes: { classify: 'gone' } } },
    );
    await select(user, card(canvas, 'classify'));
    const picker = await screen.findByRole('combobox', { name: 'Route' });
    expect(await within(picker).findByRole('option', { name: 'gone (not found)' })).toBeVisible();
    expect(
      screen.getByText(
        "gone isn't a route in this workspace: runs that reach this step will fail. Pick another route.",
      ),
    ).toBeVisible();
  });

  it('REQ-416: deleting a routed step drops its route from the draft', async () => {
    const base = workflowFor(WF);
    const { canvas, user, calls } = await openBuilder(
      {},
      { ...base, definition: { ...base.definition, ai_routes: { classify: 'fast' } } },
    );
    await select(user, card(canvas, 'classify'));
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(latest(calls).nodes.map((n) => n.id)).not.toContain('classify');
    });
    expect(Object.hasOwn(latest(calls), 'ai_routes')).toBe(false);
  });

  it('REQ-416: non-AI steps get no picker, and outside production nothing about routes is read', async () => {
    const first = await openBuilder();
    await select(first.user, card(first.canvas, 'issue_refund'));
    await screen.findByRole('region', { name: /^Settings/ });
    expect(screen.queryByRole('combobox', { name: 'Route' })).toBeNull();
    first.unmount();

    const graded = await openBuilder({ 'GET /ops/flags': flags('graded', ON) });
    await select(graded.user, card(graded.canvas, 'classify'));
    await screen.findByRole('region', { name: /^Settings/ });
    expect(screen.queryByRole('combobox', { name: 'Route' })).toBeNull();
    expect(graded.calls.some((c) => c.path.startsWith('/ai/'))).toBe(false);
  });

  it('REQ-416: undo takes back a new AI step and its default route together, and a picked route', async () => {
    const { canvas, user, calls } = await openBuilder();
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ai/default-route')).toBe(true);
      expect(calls.some((c) => c.path === '/ai/routes')).toBe(true);
    });
    await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(dialog).getByRole('radio', { name: /Ask AI/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    let added = '';
    await waitFor(() => {
      added = Object.keys(latest(calls).ai_routes ?? {})[0] ?? '';
      expect(added).not.toBe('');
    });
    expect(canvas.querySelector(`[data-id="${added}"]`)).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(canvas.querySelector(`[data-id="${added}"]`)).toBeNull();
    });

    await select(user, card(canvas, 'classify'));
    const picker = await screen.findByRole('combobox', { name: 'Route' });
    await user.selectOptions(picker, 'fast');
    expect(picker).toHaveValue('fast');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await select(user, card(canvas, 'classify'));
    expect(await screen.findByRole('combobox', { name: 'Route' })).toHaveValue('');
  });

  it('REQ-416: a retired default route is not given to new AI steps', async () => {
    const { canvas, user, calls } = await openBuilder({
      'GET /ai/default-route': () => json(200, { route: 'old', version: 4 }),
    });
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ai/routes')).toBe(true);
    });
    await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(dialog).getByRole('radio', { name: /Ask AI/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    expect(await screen.findByRole('combobox', { name: 'Route' })).toHaveValue('');
  });

  it('REQ-416: an Issues fix that deletes a routed step drops its route too', async () => {
    const base = workflowFor(WF);
    const orphan = { id: 'orphan', type: 'ai', params: {}, next: null };
    const nodes = [...base.definition.nodes, orphan];
    const { user, calls } = await openBuilder(
      {
        'POST /workflows/validate': () =>
          json(200, {
            ...CLEAN,
            lint: [
              {
                code: 'unreachable_node',
                path: `nodes.${String(nodes.length - 1)}`,
                node_id: 'orphan',
                field: null,
                message: 'never runs',
              },
            ],
          }),
      },
      { ...base, definition: { ...base.definition, nodes, ai_routes: { orphan: 'fast' } } },
    );
    const issues = await screen.findByRole('region', { name: 'Issues' });
    await user.click(await within(issues).findByRole('button', { name: 'Show issues (1)' }));
    await user.click(within(issues).getByRole('button', { name: 'Delete orphan' }));
    await waitFor(() => {
      expect(latest(calls).nodes.map((n) => n.id)).not.toContain('orphan');
    });
    expect(Object.hasOwn(latest(calls), 'ai_routes')).toBe(false);
  });

  it('REQ-416: in production with provider connections off, no picker and no route reads', async () => {
    const { canvas, user, calls } = await openBuilder({
      'GET /ops/flags': flags('production', ['RELAY_AI_GATEWAY']),
    });
    await select(user, card(canvas, 'classify'));
    await screen.findByRole('region', { name: /^Settings/ });
    expect(screen.queryByRole('combobox', { name: 'Route' })).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/ai/'))).toBe(false);
  });
});
