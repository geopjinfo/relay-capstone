// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RedactedDefinition,
  WorkflowDefinition,
  type TemplateSummary,
  type ValidateResponse,
  type Workflow,
} from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

// REQ-519: one place to start a workflow: a showcase template, a description, or blank.

const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});
const flags = (profile: string, compiler: boolean, templates: boolean): Response =>
  json(200, {
    profile,
    flags: [flag('NL_COMPILER_ENABLED', compiler), flag('RELAY_TEMPLATES', templates)],
  });

const summary = (
  id: string,
  name: string,
  showcase: TemplateSummary['showcase'],
): TemplateSummary => ({
  id,
  name,
  description: `${name} description`,
  why: null,
  showcase,
  trigger_type: 'webhook',
  step_count: 2,
  step_types: ['approval', 'order_action'],
  fields: [],
  samples: [],
});
// Out of rank order on purpose, with a plain template in between.
const TEMPLATES = [
  summary('wf_incident_rollback', 'Incident to rollback', {
    rank: 3,
    story: 'Reverts after an approval.',
  }),
  summary('wf_expense', 'Expense approval', null),
  summary('wf_refund_once', 'Refund with no double charge', { rank: 1, story: 'Refunds once.' }),
  summary('wf_triage_guarded', 'Support triage with injection defence', {
    rank: 2,
    story: 'Holds an injected ticket.',
  }),
];
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };

function stored(call: Recorded): Workflow {
  const definition = RedactedDefinition.parse(JSON.parse(call.body ?? '{}'));
  return {
    id: definition.id,
    name: definition.name,
    description: null,
    status: 'draft',
    trigger_type: definition.trigger.type,
    created_at: '2026-12-08T08:00:00.000Z',
    updated_at: '2026-12-08T08:00:00.000Z',
    published_at: null,
    definition,
  };
}

// The page names a blank workflow from crypto.randomUUID; a fixed one lets the fake serve it back.
const UUID = '0b6e7c1a-2f4d-4c8e-9a1b-3d5f7e9c1b2a';
const BLANK = `wf_${UUID.replaceAll('-', '')}`;
beforeEach(() => {
  vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue(UUID);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function open(
  routes: Record<string, Responder> = {},
  options: { compiler?: boolean; templates?: boolean; profile?: string } = {},
) {
  const { compiler = true, templates = true, profile = 'production' } = options;
  let created: Workflow | null = null;
  const view = renderSignedIn({
    hash: '#/new',
    routes: {
      'GET /ops/flags': () => flags(profile, compiler, templates),
      'GET /templates': () => json(200, { templates: TEMPLATES }),
      'POST /workflows': (call) => {
        created = stored(call);
        return json(201, created);
      },
      // The builder reads back what the page stored.
      [`GET /workflows/${BLANK}`]: () =>
        created === null ? apiError(404, 'not_found', 'Not found') : json(200, created),
      [`GET /workflows/${BLANK}/builder/draft`]: () =>
        json(200, { draft: null, commit_unpublishes: false }),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
      ...routes,
    },
  });
  return { ...view, user: userEvent.setup() };
}

const section = (name: string) => screen.findByRole('region', { name });
const writes = (calls: readonly Recorded[]) =>
  calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');

describe('new workflow start screen', () => {
  it('REQ-519: Workflows links the start screen, which offers template, describe and blank in that order', async () => {
    const view = renderSignedIn({
      hash: '#/workflows',
      routes: {
        'GET /ops/flags': () => flags('production', true, true),
        'GET /workflows': () => json(200, { workflows: [], next_cursor: null }),
      },
    });
    const link = await screen.findByRole('link', { name: 'New workflow' });
    expect(link.getAttribute('href')).toBe('#/new');
    view.unmount();

    open();
    await pageHeading('New workflow');
    const headings = (await screen.findAllByRole('heading', { level: 2 })).map(
      (h) => h.textContent,
    );
    expect(headings).toEqual(['From a template', 'Describe it', 'Blank']);
  });

  it('REQ-519: lists the showcase templates by rank, each linking to its use page, then the gallery', async () => {
    open();
    const templates = await section('From a template');
    await within(templates).findByRole('link', { name: 'Refund with no double charge' });
    const links = within(templates)
      .getAllByRole('link')
      .map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['Refund with no double charge', '#/templates/wf_refund_once/use'],
      ['Support triage with injection defence', '#/templates/wf_triage_guarded/use'],
      ['Incident to rollback', '#/templates/wf_incident_rollback/use'],
      ['Browse all templates', '#/templates'],
    ]);
    expect(within(templates).getByText('Refunds once.')).toBeTruthy();
    expect(within(templates).queryByText('Expense approval')).toBeNull();
  });

  it('REQ-519: describe links the plain English page when the compiler is on', async () => {
    open();
    const describe = await section('Describe it');
    const link = await within(describe).findByRole('link', {
      name: 'Describe it in plain English',
    });
    expect(link.getAttribute('href')).toBe('#/describe');
  });

  it('REQ-519: with templates and the compiler off, both sections say so and link nothing, and blank still works', async () => {
    const { calls, user } = open({}, { compiler: false, templates: false, profile: 'graded' });
    const templates = await section('From a template');
    await within(templates).findByText(/Templates are off/);
    expect(within(templates).queryAllByRole('link')).toEqual([]);
    const describe = await section('Describe it');
    expect(within(describe).getByText(/Drafting from a description is off/)).toBeTruthy();
    expect(within(describe).queryAllByRole('link')).toEqual([]);
    expect(calls.some((c) => c.path === '/templates')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Start blank' }));
    await waitFor(() => {
      expect(window.location.hash).toBe(`#/workflows/${BLANK}/builder`);
    });
  });

  it('REQ-519: Start blank stores one unpublished workflow with no steps and opens its builder', async () => {
    const { calls, user } = open();
    const blank = await section('Blank');
    const button = within(blank).getByRole('button', { name: 'Start blank' });
    await user.dblClick(button);
    await screen.findByRole('group', { name: 'Builder canvas' });

    const posted = writes(calls);
    expect(posted.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /workflows']);
    const definition = WorkflowDefinition.parse(JSON.parse(posted[0]?.body ?? '{}'));
    expect(definition).toMatchObject({
      name: 'Untitled workflow',
      trigger: { type: 'manual' },
      entry: '',
      nodes: [],
    });
    expect(definition.id).toBe(BLANK);
    expect(window.location.hash).toBe(`#/workflows/${BLANK}/builder`);
    expect(calls.some((c) => c.path.endsWith('/publish'))).toBe(false);
  });

  it('REQ-519: a refused blank create shows the error and stays on the page', async () => {
    const { calls, user } = open({
      'POST /workflows': () => apiError(403, 'forbidden', 'Editors and above can create workflows'),
    });
    const blank = await section('Blank');
    await user.click(within(blank).getByRole('button', { name: 'Start blank' }));
    await within(blank).findByText(/Editors and above can create workflows/);
    expect(window.location.hash).toBe('#/new');
    expect(
      within(blank).getByRole('button', { name: 'Start blank' }).getAttribute('aria-disabled'),
    ).toBe('false');
    expect(writes(calls)).toHaveLength(1);
  });

  it('REQ-519: pressing Start blank again after a refused create stores the workflow', async () => {
    let refuse = true;
    let created: Workflow | null = null;
    const { calls, user } = open({
      'POST /workflows': (call) => {
        if (refuse) return apiError(503, 'unavailable', 'Try again in a moment');
        created = stored(call);
        return json(201, created);
      },
      [`GET /workflows/${BLANK}`]: () =>
        created === null ? apiError(404, 'not_found', 'Not found') : json(200, created),
    });
    const blank = await section('Blank');
    await user.click(within(blank).getByRole('button', { name: 'Start blank' }));
    await within(blank).findByText(/Try again in a moment/);
    refuse = false;
    await user.click(within(blank).getByRole('button', { name: 'Start blank' }));
    await screen.findByRole('group', { name: 'Builder canvas' });
    expect(window.location.hash).toBe(`#/workflows/${BLANK}/builder`);
    expect(writes(calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /workflows',
      'POST /workflows',
    ]);
  });

  it('REQ-519: while the flags load the page shows Loading, and a failed read offers a retry', async () => {
    let answer: (() => void) | undefined;
    let fail = true;
    const { user } = open({
      'GET /ops/flags': () =>
        new Promise<Response>((resolve) => {
          answer = () => {
            resolve(
              fail
                ? apiError(500, 'internal', 'Flags are unavailable')
                : flags('production', true, true),
            );
          };
        }),
    });
    const page = await screen.findByRole('region', { name: 'New workflow' });
    expect(await within(page).findByRole('status')).toHaveTextContent(/Loading/);
    expect(within(page).queryByRole('region', { name: 'Blank' })).toBeNull();
    await waitFor(() => {
      expect(answer).toBeDefined();
    });
    act(() => answer?.());
    const retry = await within(page).findByRole('button', { name: 'Try again' });
    expect(within(page).getByRole('alert')).toHaveTextContent('Flags are unavailable');
    expect(within(page).queryByRole('region', { name: 'Blank' })).toBeNull();
    fail = false;
    answer = undefined;
    await user.click(retry);
    await waitFor(() => {
      expect(answer).toBeDefined();
    });
    act(() => answer?.());
    expect(
      within(await section('Blank')).getByRole('button', { name: 'Start blank' }),
    ).toBeInTheDocument();
  });

  it('REQ-519: a template list that fails shows a retry, and the other options still work', async () => {
    let fail = true;
    const { user } = open({
      'GET /templates': () =>
        fail
          ? apiError(500, 'internal', 'Templates are unavailable')
          : json(200, { templates: TEMPLATES }),
    });
    const templates = await section('From a template');
    const retry = await within(templates).findByRole('button', { name: 'Try again' });
    expect(within(await section('Describe it')).getByRole('link')).toBeTruthy();
    expect(
      within(await section('Blank')).getByRole('button', { name: 'Start blank' }),
    ).toBeEnabled();
    fail = false;
    await user.click(retry);
    await within(templates).findByRole('link', { name: 'Refund with no double charge' });
  });

  it('REQ-519: leaving the page before the create lands keeps the person where they went', async () => {
    let land: (() => void) | undefined;
    const { calls, user } = open({
      'POST /workflows': (call) =>
        new Promise<Response>((resolve) => {
          land = () => {
            resolve(json(201, stored(call)));
          };
        }),
    });
    const blank = await section('Blank');
    const button = within(blank).getByRole('button', { name: 'Start blank' });
    await user.click(button);
    await waitFor(() => {
      expect(land).toBeDefined();
    });
    // Busy, still focused, and a second press stores nothing more.
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.textContent).toBe('Starting…');
    expect(document.activeElement).toBe(button);
    await user.click(button);
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/workflows')).toHaveLength(1);
    const page = screen.getByRole('region', { name: 'New workflow' });
    await user.click(within(page).getByRole('link', { name: 'Workflows' }));
    await pageHeading('Workflows');
    await act(async () => {
      land?.();
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(window.location.hash).toBe('#/workflows');
  });

  it('REQ-519: with no showcase the deployment can run, the section says so and still links the gallery', async () => {
    open({
      'GET /templates': () =>
        json(200, { templates: [summary('wf_expense', 'Expense approval', null)] }),
    });
    const templates = await section('From a template');
    await within(templates).findByText('No showcase template can run on this deployment.');
    expect(
      within(templates)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Browse all templates']);
  });

  it('REQ-519: a token tab gets Page not found', async () => {
    renderConsole({ hash: '#/new' });
    await screen.findByRole('heading', { name: 'Page not found' });
  });

  it('REQ-519: axe finds no violation with all three options offered', async () => {
    open();
    await within(await section('From a template')).findByRole('link', {
      name: 'Refund with no double charge',
    });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
