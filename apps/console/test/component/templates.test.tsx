// @vitest-environment jsdom
import '../support/dom.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TemplateManifest, type TemplateDetail, type TemplateSummary } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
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
    trigger_type: d.trigger.type,
    step_count: d.nodes.length,
    step_types: [...new Set(d.nodes.map((n) => n.type))].sort(),
    fields: m.fields.map((f) => ({ label: f.label, pointer: f.pointer })),
    samples: m.samples.map((s) => ({ name: s.name, expected_status: s.expected_status })),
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
  });

  it('REQ-342: search, trigger and step filters narrow the cards, and Clear filters brings them back', async () => {
    const user = userEvent.setup();
    await openGallery();
    const names = () =>
      screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent);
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
    expect(
      within(within(dialog).getByRole('region', { name: 'What you can set' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Webhook secret', 'Support channel']);
    await user.click(within(dialog).getByRole('button', { name: 'Try Refund approved' }));
    expect(await within(dialog).findByText(/Showing \d of 6/)).toBeInTheDocument();
    expect(JSON.parse(sent.at(0) ?? '{}')).toEqual({ sample: 'Refund approved' });
    await user.click(within(dialog).getByRole('button', { name: 'Show the end' }));
    expect(within(dialog).getByText('Showing 6 of 6')).toBeInTheDocument();
    const lines = within(
      within(dialog).getByRole('region', { name: 'Simulation of Refund approved' }),
    )
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(lines.at(0)).toBe('classify would succeed.');
    expect(lines.at(-1)).toBe('The run would succeed after 4 steps.');
    await user.click(within(dialog).getByRole('button', { name: 'Previous' }));
    expect(within(dialog).getByText('Showing 5 of 6')).toBeInTheDocument();
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(templateCalls(calls).filter((p) => p.endsWith('/simulate'))).toHaveLength(1);
  });

  it('REQ-342: playback moves on by itself and stops at the end', async () => {
    const user = userEvent.setup();
    await openGallery({
      'POST /templates/wf_support_triage/simulate': () => ndjson(APPROVED),
    });
    await user.click(screen.getByRole('button', { name: `Preview ${TRIAGE.definition.name}` }));
    const dialog = await screen.findByRole('dialog', { name: TRIAGE.definition.name });
    await user.click(within(dialog).getByRole('button', { name: 'Try Refund approved' }));
    await within(dialog).findByText('Showing 1 of 6');
    expect(within(dialog).getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(
      await within(dialog).findByText('Showing 6 of 6', {}, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Play' })).toBeInTheDocument();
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

  it('REQ-342: the gallery has no axe violations', async () => {
    const { container } = await openGallery();
    expect(await axeViolations(container)).toEqual([]);
  });
});
