// @vitest-environment jsdom
import '../support/dom.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  TemplateManifest,
  type TemplateDetail,
  type TemplateInstantiateResponse,
} from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

// Under jsdom import.meta.url isn't a file URL, so find the repo from the working directory.
function detailOf(id: string): TemplateDetail {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const file = join(dir, 'templates', id, 'manifest.json');
    if (existsSync(file)) {
      const m = TemplateManifest.parse(JSON.parse(readFileSync(file, 'utf8')));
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
        definition: d,
      };
    }
    if (dirname(dir) === dir) throw new Error(`templates/${id} not found`);
  }
}

const TRIAGE = detailOf('wf_support_triage');
const RUNAWAY = detailOf('wf_runaway');
const SECRET = 'g'.repeat(43);

const ON: Record<string, Responder> = {
  'GET /ops/flags': () =>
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
    }),
  'GET /templates/wf_support_triage': () => json(200, TRIAGE),
  'GET /templates/wf_runaway': () => json(200, RUNAWAY),
};

const made = (secret: string | null): TemplateInstantiateResponse => ({
  workflow: {
    ...workflowFor('wf_support_triage'),
    name: 'EU triage',
    status: 'draft',
    published_at: null,
  },
  webhook_secret: secret,
});

async function openWizard(id: string, routes: Record<string, Responder> = {}) {
  const sent: Recorded[] = [];
  const view = renderSignedIn({
    hash: `#/templates/${id}/use`,
    routes: {
      ...ON,
      [`POST /templates/${id}/instantiate`]: (call) => {
        sent.push(call);
        return json(201, made(SECRET));
      },
      ...routes,
    },
  });
  await screen.findByRole('heading', { level: 1, name: /^Use / });
  return { ...view, sent };
}

describe('REQ-343: use-template wizard', () => {
  it('REQ-343: a token tab gets no wizard', async () => {
    renderConsole({ hash: '#/templates/wf_support_triage/use' });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('REQ-343: with templates off the page says so and reads nothing', async () => {
    const { calls } = renderSignedIn({ hash: '#/templates/wf_support_triage/use' });
    expect(
      await screen.findByText(
        'Templates are off. They need the production profile with RELAY_TEMPLATES on.',
      ),
    ).toBeInTheDocument();
    expect(calls.map((c) => c.path).filter((p) => p.startsWith('/templates'))).toEqual([]);
  });

  it('REQ-343: name, settings and a made-for-me secret become a draft, with the secret shown once', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('wf_support_triage');
    const name = screen.getByRole('textbox', { name: 'Workflow name' });
    expect(name).toHaveValue(TRIAGE.name);
    await user.clear(name);
    await user.type(name, 'EU triage');
    const channel = screen.getByRole('textbox', { name: 'Support channel' });
    expect(channel).toHaveValue('#support');
    await user.clear(channel);
    await user.type(channel, '#eu-support');
    expect(screen.getByRole('radio', { name: /Make one for me/ })).toBeChecked();
    expect(screen.getByText(/nobody can read it back/)).toBeInTheDocument();
    const review = screen.getByRole('region', { name: 'Review' });
    expect(within(review).getByText('#eu-support')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create draft' }));

    expect(await screen.findByRole('heading', { level: 1, name: 'Draft created' })).toHaveFocus();
    expect(JSON.parse(sent[0]?.body ?? 'null')).toEqual({
      name: 'EU triage',
      values: { '/nodes/5/params/to': '#eu-support' },
    });
    expect(screen.getByText(SECRET)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy the webhook secret' })).toBeInTheDocument();
    const checklist = screen.getByRole('region', { name: 'Before you publish' });
    expect(
      within(checklist)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Copy the webhook secret now. Relay shows it only this once.',
      'Give the sender the webhook URL and secret, and keep the secret out of chat and email.',
      'Check every setting against your own systems; the template ships example values.',
      'Try the draft with a sample in the builder before you publish it.',
      'Decide who approves the approval steps.',
      'Publish from the builder when the checks pass. Until then nothing runs.',
    ]);
    expect(screen.getByRole('link', { name: 'Open the draft in the builder' })).toHaveAttribute(
      'href',
      '#/workflows/wf_support_triage/builder',
    );
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-343: an own secret is sent once and never shown back', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('wf_support_triage', {
      'POST /templates/wf_support_triage/instantiate': (call) => {
        sent.push(call);
        return json(201, made(null));
      },
    });
    await user.click(screen.getByRole('radio', { name: 'Use my own' }));
    await user.type(screen.getByLabelText(/Your secret/), 'my-own-secret-of-24-chars');
    await user.type(screen.getByRole('textbox', { name: /Workflow id/ }), 'wf_eu_triage');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    await screen.findByRole('heading', { level: 1, name: 'Draft created' });
    expect(JSON.parse(sent[0]?.body ?? 'null')).toMatchObject({
      id: 'wf_eu_triage',
      webhook_secret: 'my-own-secret-of-24-chars',
    });
    expect(screen.queryByRole('region', { name: 'Webhook secret' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Relay shows it only this once/)).not.toBeInTheDocument();
  });

  it('REQ-343: problems are listed, marked on their fields and nothing is sent', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('wf_support_triage');
    await user.clear(screen.getByRole('textbox', { name: 'Workflow name' }));
    await user.type(screen.getByRole('textbox', { name: /Workflow id/ }), '-bad id');
    await user.click(screen.getByRole('radio', { name: 'Use my own' }));
    await user.type(screen.getByLabelText(/Your secret/), 'short');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Fix 3 things before creating the draft.',
    );
    expect(screen.getByRole('alert')).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'Workflow name' })).toHaveAccessibleDescription(
      'Give the workflow a name.',
    );
    expect(screen.getByLabelText(/Your secret/)).toHaveAttribute('aria-invalid', 'true');
    expect(sent).toEqual([]);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-343: a number setting must be a number, and a manual template asks for no secret', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('wf_runaway', {
      'POST /templates/wf_runaway/instantiate': (call) => {
        sent.push(call);
        return json(201, made(null));
      },
    });
    expect(screen.queryByRole('group', { name: 'Webhook secret' })).not.toBeInTheDocument();
    const cap = screen.getByRole('textbox', { name: 'Step cap' });
    expect(cap).toHaveValue('12');
    await user.clear(cap);
    await user.type(cap, 'many');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(cap).toHaveAccessibleDescription('Enter a number.');
    await user.clear(cap);
    await user.type(cap, '20');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    await screen.findByRole('heading', { level: 1, name: 'Draft created' });
    expect(JSON.parse(sent[0]?.body ?? 'null')).toEqual({
      name: RUNAWAY.name,
      values: { '/limits/max_steps': 20 },
    });
  });

  it('REQ-343: a refused create keeps the form and says why', async () => {
    const user = userEvent.setup();
    await openWizard('wf_support_triage', {
      'POST /templates/wf_support_triage/instantiate': () =>
        apiError(400, 'invalid_request', "The values don't fit template wf_support_triage"),
    });
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(
      await screen.findByText("The values don't fit template wf_support_triage", { exact: false }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Draft created' })).not.toBeInTheDocument();
    });
  });
});
