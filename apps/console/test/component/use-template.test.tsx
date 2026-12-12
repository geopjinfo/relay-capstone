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
        why: m.why ?? null,
        trigger_type: d.trigger.type,
        step_count: d.nodes.length,
        step_types: [...new Set(d.nodes.map((n) => n.type))].sort(),
        fields: m.fields.map((f) => ({ label: f.label, pointer: f.pointer })),
        samples: m.samples.map((s) => ({ name: s.name, expected_status: s.expected_status })),
        showcase: m.showcase ?? null,
        definition: d,
      };
    }
    if (dirname(dir) === dir) throw new Error(`templates/${id} not found`);
  }
}

const TRIAGE = detailOf('wf_support_triage');
const RUNAWAY = detailOf('wf_runaway');
const LEADS = detailOf('lead_qualification');
const CRM = '/nodes/1/params/headers/Authorization';
const CRM_LABEL = 'CRM Authorization header';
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
  await screen.findByRole('button', { name: 'Create draft' });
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
    let answer: (r: Response) => void = () => undefined;
    const sent: Recorded[] = [];
    const { queryClient } = await openWizard('wf_support_triage', {
      'POST /templates/wf_support_triage/instantiate': (call) => {
        sent.push(call);
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      },
    });
    expect(await axeViolations(document.body)).toEqual([]);
    expect(screen.getByRole('heading', { level: 2, name: 'Try it' })).toBeInTheDocument();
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
    // A second press while the first is in flight sends nothing.
    await user.click(await screen.findByRole('button', { name: 'Creating the draft…' }));
    await user.keyboard('{Enter}');
    expect(sent).toHaveLength(1);
    answer(json(201, made(SECRET)));

    expect(await screen.findByRole('heading', { level: 1, name: 'Draft created' })).toHaveFocus();
    // The one-time secret is in neither cache.
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(SECRET);
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((m) => m.state.data),
      ),
    ).not.toContain(SECRET);
    expect(screen.getByText(/Webhook URL: .*\/hooks\/wf_support_triage$/)).toBeInTheDocument();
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
    // Fixing one field keeps focus in it while other problems remain.
    const name = screen.getByRole('textbox', { name: 'Workflow name' });
    await user.type(name, 'EU');
    expect(name).toHaveFocus();
    expect(name).toHaveValue('EU');
    expect(screen.getByRole('alert')).toHaveTextContent('Fix 2 things');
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
    const cap = screen.getByRole('spinbutton', { name: 'Step cap' });
    expect(cap).toHaveValue(12);
    await user.clear(cap);
    await user.type(cap, '2.5');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(cap).toHaveAccessibleDescription('Enter a whole number.');
    expect(screen.getByRole('alert')).toHaveTextContent('Fix 1 thing');
    await user.clear(cap);
    await user.type(cap, '20');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    await screen.findByRole('heading', { level: 1, name: 'Draft created' });
    expect(JSON.parse(sent[0]?.body ?? 'null')).toEqual({
      name: RUNAWAY.name,
      values: { '/limits/max_steps': 20 },
    });
  });

  it('REQ-343: a long own secret is refused, and switching back clears its problem', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('wf_support_triage');
    await user.click(screen.getByRole('radio', { name: 'Use my own' }));
    await user.click(screen.getByLabelText(/Your secret/));
    await user.paste('x'.repeat(257));
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Fix 1 thing');
    expect(screen.getByLabelText(/Your secret/)).toHaveAccessibleDescription(
      'Use 16 to 256 characters.',
    );
    await user.click(screen.getByRole('radio', { name: /Make one for me/ }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('REQ-343: a template that cannot be read says so', async () => {
    renderSignedIn({
      hash: '#/templates/wf_gone/use',
      routes: {
        ...ON,
        'GET /templates/wf_gone': () => apiError(404, 'not_found', 'Template wf_gone not found'),
      },
    });
    expect(await screen.findByText(/Template wf_gone not found/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Use a template' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create draft' })).not.toBeInTheDocument();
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

describe('REQ-344: credential fields in the use-template form', () => {
  const flagsWith =
    (secrets: boolean): Responder =>
    () =>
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
          {
            name: 'RELAY_SECRETS',
            value: secrets,
            source: 'env',
            graded: 'forced_off',
            description: 's',
          },
        ],
      });

  it('REQ-344: a redacted header is required and masked, and Review never shows the token', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('lead_qualification', {
      'GET /ops/flags': flagsWith(false),
      'GET /templates/lead_qualification': () => json(200, LEADS),
      'POST /templates/lead_qualification/instantiate': (call) => {
        sent.push(call);
        return json(201, made(SECRET));
      },
    });
    expect(screen.queryByRole('radio', { name: /^Use a stored secret/ })).not.toBeInTheDocument();
    const token = screen.getByLabelText(/Header value/);
    expect(token).toHaveAttribute('type', 'password');
    expect(token).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(token).toHaveAccessibleDescription(
      'The whole Authorization header value, as the service expects it. Enter the token, or use a stored secret.',
    );
    expect(sent).toEqual([]);
    await user.type(token, 'Bearer crm-token-123');
    const review = screen.getByRole('region', { name: 'Review' });
    expect(within(review).getByText('Set (hidden)')).toBeInTheDocument();
    expect(review).not.toHaveTextContent('crm-token-123');
    expect(await axeViolations(document.body)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    await screen.findByRole('heading', { level: 1, name: 'Draft created' });
    expect(JSON.parse(sent[0]?.body ?? 'null')).toMatchObject({
      values: { [CRM]: 'Bearer crm-token-123' },
    });
  });

  it('REQ-344: with RELAY_SECRETS on the header can name a stored secret instead', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('lead_qualification', {
      'GET /ops/flags': flagsWith(true),
      'GET /templates/lead_qualification': () => json(200, LEADS),
      'POST /templates/lead_qualification/instantiate': (call) => {
        sent.push(call);
        return json(201, made(SECRET));
      },
    });
    // A token typed first is dropped on switching, so it can't ride along as a secret name.
    await user.type(screen.getByLabelText(/Header value/), 'Bearer typed-first');
    await user.click(screen.getByRole('radio', { name: `Use a stored secret for ${CRM_LABEL}` }));
    const name = screen.getByRole('textbox', { name: `Stored secret name for ${CRM_LABEL}` });
    expect(name).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(await axeViolations(document.body)).toEqual([]);
    await user.click(screen.getByRole('radio', { name: `Paste the token for ${CRM_LABEL}` }));
    expect(screen.getByLabelText(/Header value/)).toHaveValue('');
    expect(screen.getByLabelText(/Header value/)).toHaveAttribute('aria-invalid', 'false');
    await user.click(screen.getByRole('radio', { name: `Use a stored secret for ${CRM_LABEL}` }));
    await user.type(
      screen.getByRole('textbox', { name: `Stored secret name for ${CRM_LABEL}` }),
      'CRM_TOKEN',
    );
    const review = screen.getByRole('region', { name: 'Review' });
    expect(within(review).getByText('Stored secret CRM_TOKEN')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    await screen.findByRole('heading', { level: 1, name: 'Draft created' });
    expect(JSON.parse(sent[0]?.body ?? 'null')).toMatchObject({
      values: { [CRM]: { $secret: 'CRM_TOKEN' } },
    });
  });

  it('REQ-343: two credentials name their controls apart, so no two controls share a name', async () => {
    const user = userEvent.setup();
    await openWizard('order_fraud_hold', {
      'GET /ops/flags': flagsWith(true),
      'GET /templates/order_fraud_hold': () => json(200, detailOf('order_fraud_hold')),
    });
    const hold = 'Store Authorization header (hold)';
    const release = 'Store Authorization header (release)';
    expect(screen.getByRole('radio', { name: `Paste the token for ${hold}` })).toBeChecked();
    expect(screen.getByRole('radio', { name: `Paste the token for ${release}` })).toBeChecked();
    expect(screen.getByLabelText(`Header value (hidden as you type) for ${hold}`)).toHaveValue('');
    await user.click(screen.getByRole('radio', { name: `Use a stored secret for ${release}` }));
    expect(
      screen.getByRole('textbox', { name: `Stored secret name for ${release}` }),
    ).toBeInTheDocument();
    // The visible text stays short; only the accessible name carries the field.
    expect(screen.getAllByText('Use a stored secret')).toHaveLength(2);
    const form = screen.getByRole('button', { name: 'Create draft' }).closest('form');
    if (form === null) throw new Error('the wizard has no form');
    const names = [...form.querySelectorAll<HTMLInputElement>('input, textarea')].map(
      (c) => c.labels?.[0]?.textContent ?? c.getAttribute('aria-label'),
    );
    expect(names.length).toBeGreaterThan(8);
    expect(new Set(names).size).toBe(names.length);
    expect(await axeViolations(document.body)).toEqual([]);
  });
});

describe('REQ-345: using a template saved in this workspace', () => {
  const URL_FIELD = '/nodes/1/params/url';
  const TO_FIELD = '/nodes/3/params/to';
  const MASKED_URL = 'https://crm.example.test/leads?api_key=[Redacted]';

  /** The lead template as a member saved it: part of the URL and a whole recipient stripped. */
  function saved(): TemplateDetail {
    const nodes = LEADS.definition.nodes.map((n, i) =>
      i === 1
        ? { ...n, params: { ...n.params, url: MASKED_URL } }
        : i === 3
          ? { ...n, params: { ...n.params, to: '[Redacted]' } }
          : n,
    );
    return {
      ...LEADS,
      id: 'saved-leads',
      source: 'workspace',
      fields: [
        { label: 'Webhook secret', pointer: '/trigger/secret' },
        { label: `Value for ${URL_FIELD}`, pointer: URL_FIELD },
        { label: `Value for ${TO_FIELD}`, pointer: TO_FIELD },
        { label: `Value for ${CRM}`, pointer: CRM },
      ],
      definition: { ...LEADS.definition, nodes },
    };
  }

  it('REQ-345: a partly masked string is prefilled and must lose the marker; a stripped non-header value is a hidden value with no stored-secret choice', async () => {
    const user = userEvent.setup();
    const { sent } = await openWizard('saved-leads', {
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: ['RELAY_TEMPLATES', 'RELAY_SECRETS'].map((name) => ({
            name,
            value: true,
            source: 'env',
            graded: 'forced_off',
            description: 'f',
          })),
        }),
      'GET /templates/saved-leads': () => json(200, saved()),
    });
    const url = screen.getByRole('textbox', { name: `Value for ${URL_FIELD}` });
    expect(url).toHaveValue(MASKED_URL);
    const to = screen.getByLabelText(`Value (hidden as you type) for Value for ${TO_FIELD}`);
    expect(to).toHaveAttribute('type', 'password');
    expect(to).toHaveAccessibleDescription('The value this template stripped when it was saved.');
    // Only the header keeps the stored-secret choice.
    expect(screen.getAllByRole('radio', { name: /^Use a stored secret/ })).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(url).toHaveAttribute('aria-invalid', 'true');
    expect(url).toHaveAccessibleDescription('Replace [Redacted] with the real value.');
    expect(to).toHaveAccessibleDescription(
      'The value this template stripped when it was saved. Enter the value.',
    );
    expect(sent).toEqual([]);

    await user.clear(url);
    await user.type(url, 'https://crm.example.test/leads?api_key=k-123');
    await user.type(to, '#sales');
    await user.type(screen.getByLabelText(/Header value/), 'Bearer crm-token-123');
    expect(await axeViolations(document.body)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Create draft' }));
    await screen.findByRole('heading', { level: 1, name: 'Draft created' });
    expect(JSON.parse(sent[0]?.body ?? 'null')).toMatchObject({
      values: {
        [URL_FIELD]: 'https://crm.example.test/leads?api_key=k-123',
        [TO_FIELD]: '#sales',
        [CRM]: 'Bearer crm-token-123',
      },
    });
  });
});
