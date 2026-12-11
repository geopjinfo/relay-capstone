// @vitest-environment jsdom
import '../support/dom.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TemplateManifest, type TemplateDetail, type TemplateSummary } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { claimProblems } from '../../src/copy/copy.js';
import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '../../src/hooks/query-keys.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

afterEach(() => {
  vi.restoreAllMocks();
});

// Under jsdom import.meta.url isn't a file URL, so find the repo from the working directory.
function manifest(id: string): TemplateManifest {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const file = join(dir, 'templates', id, 'manifest.json');
    if (existsSync(file)) return TemplateManifest.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (dirname(dir) === dir) throw new Error(`templates/${id} not found`);
  }
}

function summaryOf(m: TemplateManifest): TemplateSummary {
  const d = m.definition;
  return {
    id: m.id,
    name: d.name,
    description: d.description ?? null,
    why: m.why ?? null,
    trigger_type: d.trigger.type,
    step_count: d.nodes.length,
    step_types: [...new Set(d.nodes.map((n) => n.type))].sort(),
    fields: m.fields.map((f) => ({ label: f.label, pointer: f.pointer })),
    samples: m.samples.map((s) => ({ name: s.name, expected_status: s.expected_status })),
    showcase: m.showcase ?? null,
  };
}

const TRIAGE = manifest('wf_support_triage');
const RUNAWAY = manifest('wf_runaway');
const SLOW = manifest('wf_slow_fulfillment');
// A template whose steps this deployment lacks, as an extension template would be with the
// extension catalog off.
const MAILER: TemplateSummary = {
  ...summaryOf(SLOW),
  id: 'wf_mailer',
  name: 'Mail the customer',
  description: 'Sends an email when an order ships.',
  step_types: ['send_email'],
};
const LIST = [TRIAGE, RUNAWAY, SLOW].map(summaryOf).concat(MAILER);
const detail: TemplateDetail = { ...summaryOf(TRIAGE), definition: TRIAGE.definition };

const catalog = {
  triggers: [{ type: 'webhook' }, { type: 'manual' }],
  nodes: ['ai', 'approval', 'condition', 'delay', 'http_request', 'notify', 'order_action'].map(
    (type) => ({ type }),
  ),
};

const flags = (profile: string, value: boolean): Response =>
  json(200, {
    profile,
    flags: [
      { name: 'RELAY_TEMPLATES', value, source: 'env', graded: 'forced_off', description: 't' },
    ],
  });

const ndjson = (lines: unknown[]): Response =>
  new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });

const step = (seq: number, node_id: string, node_type: string) => ({
  type: 'step',
  seq,
  node_id,
  node_type,
  attempt: 1,
  status: 'succeeded',
  input: {},
  output: {},
  sent: [],
  at_ms: seq,
});
const APPROVED = [
  step(1, 'classify', 'ai'),
  step(2, 'route', 'condition'),
  { type: 'approval', node_id: 'refund_gate', message: 'm', decision: 'approve', at_ms: 3 },
  step(3, 'refund_gate', 'approval'),
  step(4, 'refund', 'order_action'),
  { type: 'end', status: 'succeeded', node_id: null, steps_executed: 4, at_ms: 5 },
];

const ON: Record<string, Responder> = {
  'GET /ops/flags': () => flags('production', true),
  'GET /templates': () => json(200, { templates: LIST }),
  'GET /catalog': () => json(200, catalog),
  'GET /templates/wf_support_triage': () => json(200, detail),
};
const mainNav = () => screen.getByRole('navigation', { name: 'Main' });
const templateCalls = (calls: { path: string }[]) =>
  calls.map((c) => c.path).filter((p) => p.startsWith('/templates'));

async function openGallery(routes: Record<string, Responder> = {}) {
  const view = renderSignedIn({ hash: '#/templates', routes: { ...ON, ...routes } });
  await pageHeading('Templates');
  await screen.findByRole('heading', { level: 2, name: 'Start from a webhook' });
  return view;
}

describe('REQ-342: template gallery', () => {
  it('REQ-342: a token tab gets no Templates link and no page', async () => {
    const { calls } = renderConsole({ hash: '#/templates' });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(within(mainNav()).queryByRole('link', { name: 'Templates' })).not.toBeInTheDocument();
    expect(templateCalls(calls)).toEqual([]);
  });

  it.each([
    ['production with RELAY_TEMPLATES off', flags('production', false)],
    ['graded', flags('graded', true)],
  ])('REQ-342: %s shows templates as off, with no link and no call', async (_n, response) => {
    const { calls } = renderSignedIn({
      hash: '#/templates',
      routes: { 'GET /ops/flags': () => response.clone() },
    });
    expect(
      await screen.findByText(
        'Templates are off. They need the production profile with RELAY_TEMPLATES on.',
      ),
    ).toBeInTheDocument();
    expect(within(mainNav()).queryByRole('link', { name: 'Templates' })).not.toBeInTheDocument();
    expect(templateCalls(calls)).toEqual([]);
  });

  it('REQ-342: cards come in categories with their build-time thumbnails, never the canvas', async () => {
    const { container } = await openGallery();
    const link = await within(mainNav()).findByRole('link', { name: 'Templates' });
    expect(link).toHaveAttribute('href', '#/templates');
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Start from a webhook',
      'Start by hand',
    ]);
    const hand = screen.getByRole('region', { name: 'Start by hand' });
    expect(
      within(hand)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent),
    ).toEqual([RUNAWAY.definition.name, SLOW.definition.name, 'Mail the customer']);
    const triage = screen.getByRole('article', { name: TRIAGE.definition.name });
    expect(within(triage).getByText('6 steps · starts webhook')).toBeInTheDocument();
    expect(container.querySelector('img[src="/templates/wf_support_triage/thumbnail"]')).not.toBe(
      null,
    );
    // No React Flow on this page: thumbnails are the checked-in SVGs.
    expect(container.querySelector('.react-flow')).toBeNull();
    expect(screen.getByText('4 templates')).toBeInTheDocument();
  });

  it('REQ-344: each card with samples carries the tests-pass badge with its sample count', async () => {
    await openGallery();
    const triage = screen.getByRole('article', { name: TRIAGE.definition.name });
    expect(
      within(triage).getByText('Tests pass: 3 samples end as expected in the simulator'),
    ).toBeInTheDocument();
    const runaway = screen.getByRole('article', { name: RUNAWAY.definition.name });
    expect(
      within(runaway).getByText('Tests pass: 1 sample end as expected in the simulator'),
    ).toBeInTheDocument();
  });

  it('REQ-344: a card without samples has no tests-pass badge', async () => {
    await openGallery({
      'GET /templates': () => json(200, { templates: [{ ...summaryOf(TRIAGE), samples: [] }] }),
    });
    const triage = await screen.findByRole('article', { name: TRIAGE.definition.name });
    expect(within(triage).queryByText(/Tests pass/)).toBeNull();
  });

  it('REQ-345: templates saved in this workspace get their own group, say so, and claim no repo tests', async () => {
    const savedTriage: TemplateSummary = {
      ...summaryOf(TRIAGE),
      id: 'eu-triage',
      name: 'EU support triage',
      source: 'workspace',
    };
    await openGallery({
      'GET /templates': () => json(200, { templates: [...LIST, savedTriage] }),
    });
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Saved in this workspace',
      'Start from a webhook',
      'Start by hand',
    ]);
    const group = screen.getByRole('region', { name: 'Saved in this workspace' });
    const card = within(group).getByRole('article', { name: 'EU support triage' });
    expect(card).toHaveTextContent(
      'Saved in this workspace, with its secrets stripped and its samples anonymised.',
    );
    expect(within(card).queryByText(/Tests pass/)).toBeNull();
    expect(within(card).getByRole('link', { name: /Use this template/ })).toHaveAttribute(
      'href',
      '#/templates/eu-triage/use',
    );
    // The shipped copy stays in its own category, untouched.
    const webhook = screen.getByRole('region', { name: 'Start from a webhook' });
    expect(
      within(webhook).getByRole('article', { name: TRIAGE.definition.name }),
    ).toHaveTextContent('Tests pass: 3 samples');
    expect(screen.getByText('5 templates')).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-342: a template this deployment cannot run is disabled and says why', async () => {
    const user = userEvent.setup();
    await openGallery();
    const card = screen.getByRole('article', { name: 'Mail the customer' });
    const reason = "Needs send_email steps, which this deployment doesn't have.";
    expect(within(card).getByText(reason)).toBeInTheDocument();
    const preview = within(card).getByRole('button', { name: 'Preview Mail the customer' });
    expect(preview).toHaveAttribute('aria-disabled', 'true');
    expect(preview).toHaveAccessibleDescription(reason);
    await user.click(preview);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(card).queryByRole('link', { name: /Use this template/ })).not.toBeInTheDocument();
    const ready = screen.getByRole('article', { name: TRIAGE.definition.name });
    expect(
      within(ready).getByRole('link', { name: `Use this template ${TRIAGE.definition.name}` }),
    ).toHaveAttribute('href', '#/templates/wf_support_triage/use');
  });

  it('REQ-342: search, trigger and step filters narrow the cards, and Clear filters brings them back', async () => {
    const user = userEvent.setup();
    await openGallery();
    const names = () => screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'TRIAGE');
    expect(names()).toEqual([TRIAGE.definition.name]);
    expect(screen.getByText('1 template')).toBeInTheDocument();
    await user.clear(screen.getByRole('searchbox', { name: 'Search' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Starts' }), 'manual');
    expect(names()).toEqual([RUNAWAY.definition.name, SLOW.definition.name, 'Mail the customer']);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Uses step' }), 'condition');
    expect(names()).toEqual([RUNAWAY.definition.name]);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Starts' }), 'webhook');
    expect(names()).toEqual([TRIAGE.definition.name]);
    await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'nothing like this');
    expect(names()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(names()).toHaveLength(4);
    expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveFocus();
    // The Starts filter offers only the triggers the templates use.
    expect(
      within(screen.getByRole('combobox', { name: 'Starts' }))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Any way', 'Start from a webhook', 'Start by hand']);
  });

  it('REQ-342: the preview drawer narrates the template and Try it plays a sample back', async () => {
    const user = userEvent.setup();
    const sent: (string | null)[] = [];
    const { calls } = await openGallery({
      'POST /templates/wf_support_triage/simulate': (call) => {
        sent.push(call.body);
        return ndjson(APPROVED);
      },
    });
    const card = screen.getByRole('article', { name: TRIAGE.definition.name });
    await user.click(
      within(card).getByRole('button', { name: `Preview ${TRIAGE.definition.name}` }),
    );
    const dialog = await screen.findByRole('dialog', { name: TRIAGE.definition.name });
    expect(
      await within(dialog).findByRole('heading', { name: 'What this workflow does' }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Use this template' })).toHaveAttribute(
      'href',
      '#/templates/wf_support_triage/use',
    );
    expect(
      within(within(dialog).getByRole('region', { name: 'What you can set' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Webhook secret', 'Support channel']);
    await user.click(within(dialog).getByRole('button', { name: 'Try Refund approved' }));
    expect(await within(dialog).findByText(/Showing \d of 6/)).toBeInTheDocument();
    expect(JSON.parse(sent.at(0) ?? '{}')).toEqual({ sample: 'Refund approved' });
    await user.click(within(dialog).getByRole('button', { name: 'Pause' }));
    const before = Number(
      /Showing (\d)/.exec(within(dialog).getByText(/Showing/).textContent)?.[1],
    );
    await user.click(within(dialog).getByRole('button', { name: 'Next event' }));
    expect(within(dialog).getByText(`Showing ${String(before + 1)} of 6`)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Last event' }));
    // The live line reads the current event, not only the counter.
    expect(within(dialog).getAllByText('The run would succeed after 4 steps.')).toHaveLength(2);
    expect(within(dialog).getByText('Showing 6 of 6')).toBeInTheDocument();
    const lines = within(
      within(dialog).getByRole('region', { name: 'Simulation of Refund approved' }),
    )
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(lines.at(0)).toBe('classify would succeed.');
    expect(lines.at(-1)).toBe('The run would succeed after 4 steps.');
    await user.click(within(dialog).getByRole('button', { name: 'Previous event' }));
    expect(within(dialog).getByText('Showing 5 of 6')).toBeInTheDocument();
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(
      within(card).getByRole('button', { name: `Preview ${TRIAGE.definition.name}` }),
    ).toHaveFocus();
    // Trying stores nothing: one simulate, and every other call a read.
    const writes = calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
    expect(writes).toEqual(['POST /templates/wf_support_triage/simulate']);
  });

  it('REQ-342: playback moves on by itself and stops at the end', async () => {
    const user = userEvent.setup();
    await openGallery({
      'POST /templates/wf_support_triage/simulate': () => ndjson(APPROVED),
    });
    await user.click(screen.getByRole('button', { name: `Preview ${TRIAGE.definition.name}` }));
    const dialog = await screen.findByRole('dialog', { name: TRIAGE.definition.name });
    const clicked = performance.now();
    await user.click(within(dialog).getByRole('button', { name: 'Try Refund approved' }));
    await within(dialog).findByText('Showing 1 of 6');
    expect(within(dialog).getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    await within(dialog).findByText('Showing 2 of 6', {}, { timeout: 2_000 });
    // One event every 700 ms: the second can't show sooner than that after the click.
    expect(performance.now() - clicked).toBeGreaterThanOrEqual(700);
    expect(
      await within(dialog).findByText('Showing 6 of 6', {}, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Play' })).toBeInTheDocument();
  });

  it('REQ-342: closing the drawer mid-try cancels the simulation', async () => {
    const user = userEvent.setup();
    let signal: AbortSignal | null = null;
    await openGallery({
      'POST /templates/wf_support_triage/simulate': (call) => {
        signal = call.signal;
        return new Promise<Response>(() => undefined);
      },
    });
    await user.click(screen.getByRole('button', { name: `Preview ${TRIAGE.definition.name}` }));
    const dialog = await screen.findByRole('dialog', { name: TRIAGE.definition.name });
    await user.click(within(dialog).getByRole('button', { name: 'Try Refund approved' }));
    expect(await within(dialog).findByText('Trying Refund approved…')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(signal?.aborted).toBe(true);
    });
  });

  it('REQ-342: when the catalog cannot be read, cards stay usable and the page says so', async () => {
    await openGallery({ 'GET /catalog': () => apiError(500, 'internal_error', 'broken') });
    expect(screen.getByText(/Couldn't read this deployment's steps/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview Mail the customer' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('REQ-342: a sample that cannot be tried says so', async () => {
    const user = userEvent.setup();
    await openGallery({
      'POST /templates/wf_support_triage/simulate': () =>
        apiError(429, 'too_many_simulations', 'Too many simulations are running. Try again.'),
    });
    await user.click(screen.getByRole('button', { name: `Preview ${TRIAGE.definition.name}` }));
    const dialog = await screen.findByRole('dialog', { name: TRIAGE.definition.name });
    await user.click(within(dialog).getByRole('button', { name: 'Try Refund declined' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Refund declined couldn't be tried",
    );
  });

  it('REQ-342: cards can lift, the preview sheet slides, and only a trigger or step pick cross-fades the grid', async () => {
    const user = userEvent.setup();
    await openGallery();
    const grid = () => document.querySelector('[data-template-grid]');
    const card = screen.getByRole('article', { name: TRIAGE.definition.name });
    expect(card).toHaveClass('card-lift');
    expect(grid()).not.toHaveClass('grid-swap');
    await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'tri');
    expect(grid()).not.toHaveClass('grid-swap');
    await user.clear(screen.getByRole('searchbox', { name: 'Search' }));
    const before = grid();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Starts' }), 'manual');
    expect(grid()).toHaveClass('grid-swap');
    expect(grid()).not.toBe(before);
    const swapped = grid();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Uses step' }), 'condition');
    expect(grid()).not.toBe(swapped);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Uses step' }), '');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Starts' }), '');
    await user.click(
      within(screen.getByRole('article', { name: TRIAGE.definition.name })).getByRole('button', {
        name: `Preview ${TRIAGE.definition.name}`,
      }),
    );
    expect(await screen.findByRole('dialog', { name: TRIAGE.definition.name })).toHaveClass(
      'sheet-slide',
    );
  });

  it('REQ-342: the gallery has no axe violations', async () => {
    const { container } = await openGallery();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-342: the header offers describing a workflow instead, and each card ends with its actions', async () => {
    await openGallery();
    expect(screen.getByRole('link', { name: 'Describe it instead' })).toHaveAttribute(
      'href',
      '#/describe',
    );
    const triage = screen.getByRole('article', { name: TRIAGE.definition.name });
    const actions = within(triage).getByRole('link', {
      name: `Use this template ${TRIAGE.definition.name}`,
    }).parentElement;
    if (actions === null) throw new Error('no action row');
    // The actions are the body's last row, whatever the text above them runs to.
    expect(actions.parentElement?.lastElementChild).toBe(actions);
    expect(actions.parentElement).toHaveClass('flex-col');
    expect(within(triage).getByText(TRIAGE.definition.description ?? '')).toHaveClass(
      'line-clamp-3',
    );
    expect(
      within(actions).getByRole('button', {
        name: `Preview ${TRIAGE.definition.name}`,
      }),
    ).toBeInTheDocument();
  });
});

const SHOWCASES = ['wf_incident_rollback', 'wf_triage_guarded', 'wf_refund_once'].map((id) =>
  summaryOf(manifest(id)),
);
const showcaseFlags = (): Response =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_TEMPLATES',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 't',
      },
    ],
  });

describe('REQ-507: showcases lead the gallery', () => {
  it('REQ-507: each showcase story passes the claims check', () => {
    for (const t of SHOWCASES) expect(claimProblems(t.showcase?.story ?? ''), t.id).toEqual([]);
  });

  it('REQ-507: the three showcases come first, in rank order, each with its story', async () => {
    await openGallery({
      'GET /ops/flags': () => showcaseFlags(),
      'GET /templates': () => json(200, { templates: [summaryOf(TRIAGE), ...SHOWCASES] }),
    });
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Showcases',
      'Start from a webhook',
    ]);
    const showcases = screen.getByRole('region', { name: 'Showcases' });
    expect(
      within(showcases)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent),
    ).toEqual([
      'Refund with no double charge',
      'Support triage with injection defence',
      'Incident to rollback',
    ]);
    const refund = screen.getByRole('article', { name: 'Refund with no double charge' });
    expect(within(refund).getByText(/charged back once and only once/)).toBeInTheDocument();
    const guarded = screen.getByRole('article', { name: 'Support triage with injection defence' });
    expect(within(guarded).getByRole('button', { name: /^Preview/ })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    // Not a showcase, so it stays in its category.
    const webhook = screen.getByRole('region', { name: 'Start from a webhook' });
    expect(within(webhook).getByRole('heading', { level: 3 })).toHaveTextContent(
      TRIAGE.definition.name,
    );
  });

  it('REQ-507: the gallery with showcases has no axe violations', async () => {
    const { container } = await openGallery({
      'GET /ops/flags': () => showcaseFlags(),
      'GET /templates': () => json(200, { templates: [summaryOf(TRIAGE), ...SHOWCASES] }),
    });
    expect(await axeViolations(container)).toEqual([]);
  });
});

const aiFlags = (names: readonly string[]): Response =>
  json(200, {
    profile: 'production',
    flags: ['RELAY_TEMPLATES', ...names].map((name) => ({
      name,
      value: true,
      source: 'env',
      graded: 'forced_off',
      description: name,
    })),
  });
const liveRoute = (alias: string, retired = false) => ({
  alias,
  version: 1,
  steps: retired
    ? []
    : [
        {
          connectionId: '6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e',
          model: 'gpt-a',
          timeoutMs: 30_000,
          fallback: true,
        },
      ],
  retired,
  createdAt: '2026-12-01T00:00:00.000Z',
});
const NEEDS_AI = /^Needs an AI provider\./;
// The notice can only appear once both reads have answered, so absence is checked after that.
async function routeReadsSettled(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    for (const key of [queryKeys.aiRoutes(), queryKeys.aiDefaultRoute()])
      expect(queryClient.getQueryState(key)?.status).not.toBe('pending');
  });
}
const ROUTES_ON = ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS'];

describe('REQ-426: AI templates say when the workspace has no AI provider', () => {
  it('REQ-426: with no default route, AI templates link to Admin > AI and others say nothing', async () => {
    const { container } = await openGallery({
      'GET /ops/flags': () => aiFlags(ROUTES_ON),
      'GET /ai/routes': () => json(200, []),
      'GET /ai/default-route': () => json(200, { route: null, version: 0 }),
    });
    const triage = screen.getByRole('article', { name: TRIAGE.definition.name });
    expect(await within(triage).findByText(NEEDS_AI)).toBeInTheDocument();
    expect(within(triage).getByRole('link', { name: 'Admin > AI' })).toHaveAttribute(
      'href',
      '#/settings/admin/ai',
    );
    expect(
      within(triage).getByRole('link', { name: `Use this template ${TRIAGE.definition.name}` }),
    ).toHaveAccessibleDescription(NEEDS_AI);
    const runaway = screen.getByRole('article', { name: RUNAWAY.definition.name });
    expect(within(runaway).queryByText(NEEDS_AI)).not.toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-426: a retired default route still counts as missing', async () => {
    await openGallery({
      'GET /ops/flags': () => aiFlags(ROUTES_ON),
      'GET /ai/routes': () => json(200, [liveRoute('old', true)]),
      'GET /ai/default-route': () => json(200, { route: 'old', version: 2 }),
    });
    const triage = screen.getByRole('article', { name: TRIAGE.definition.name });
    expect(await within(triage).findByText(NEEDS_AI)).toBeInTheDocument();
  });

  it('REQ-426: a live default route shows no notice', async () => {
    const { queryClient } = await openGallery({
      'GET /ops/flags': () => aiFlags(ROUTES_ON),
      'GET /ai/routes': () => json(200, [liveRoute('fast')]),
      'GET /ai/default-route': () => json(200, { route: 'fast', version: 1 }),
    });
    await routeReadsSettled(queryClient);
    expect(queryClient.getQueryState(queryKeys.aiDefaultRoute())?.status).toBe('success');
    expect(screen.queryByText(NEEDS_AI)).not.toBeInTheDocument();
  });

  it.each([
    ['the gateway off', ['RELAY_PROVIDER_CONNECTIONS']],
    ['provider connections off', ['RELAY_AI_GATEWAY']],
  ])('REQ-426: with %s there is no notice and no route read', async (_n, on) => {
    const { calls } = await openGallery({ 'GET /ops/flags': () => aiFlags(on) });
    expect(screen.queryByText(NEEDS_AI)).not.toBeInTheDocument();
    expect(calls.map((c) => c.path).filter((p) => p.startsWith('/ai/'))).toEqual([]);
  });

  it.each([
    [
      'the routes',
      {
        'GET /ai/routes': () => apiError(500, 'internal_error', 'Internal error'),
        'GET /ai/default-route': () => json(200, { route: null, version: 0 }),
      },
    ],
    [
      'the default route',
      {
        'GET /ai/routes': () => json(200, []),
        'GET /ai/default-route': () => apiError(500, 'internal_error', 'Internal error'),
      },
    ],
  ])(
    'REQ-426: a failed read of %s shows no notice rather than a guess',
    async (_n, reads: Record<string, Responder>) => {
      const { queryClient } = await openGallery({
        'GET /ops/flags': () => aiFlags(ROUTES_ON),
        ...reads,
      });
      await routeReadsSettled(queryClient);
      expect(screen.queryByText(NEEDS_AI)).not.toBeInTheDocument();
    },
  );

  it('REQ-426: while the route reads are loading there is no notice', async () => {
    const { queryClient } = await openGallery({
      'GET /ops/flags': () => aiFlags(ROUTES_ON),
      'GET /ai/routes': () => new Promise<Response>(() => undefined),
      'GET /ai/default-route': () => json(200, { route: null, version: 0 }),
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKeys.aiDefaultRoute())?.status).toBe('success');
    });
    expect(queryClient.getQueryState(queryKeys.aiRoutes())?.status).toBe('pending');
    expect(screen.queryByText(NEEDS_AI)).not.toBeInTheDocument();
  });
});
