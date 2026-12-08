// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TenantSecretBindings, Workflow } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_expense_approval';
const AT = '2026-12-08T10:00:00.000Z';
const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});

// The seed with one step that sends two stored secrets, as a published bindings target would.
function withSecrets(): Workflow {
  const wf = workflowFor(WF);
  const [first, ...rest] = wf.definition.nodes;
  if (first === undefined) throw new Error('no nodes');
  return {
    ...wf,
    definition: {
      ...wf.definition,
      nodes: [
        {
          ...first,
          params: {
            ...first.params,
            headers: { authorization: { $secret: 'STRIPE_KEY' } },
            body: { nested: [{ $secret: 'CRM_TOKEN' }, { $secret: 'x', extra: 1 }] },
          },
        },
        ...rest,
      ],
    },
  };
}

const secret = (name: string, current: number | null = 1) => ({
  name,
  current_version: current,
  versions: 1,
  updated_at: AT,
});

function openWorkflow(
  options: { bindingsOn?: boolean; profile?: string; routes?: Record<string, Responder> } = {},
) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}`,
    routes: {
      'GET /ops/flags': () =>
        json(200, {
          profile: options.profile ?? 'production',
          flags: [
            flag('RELAY_SECRETS', true),
            flag('RELAY_SECRET_BINDINGS', options.bindingsOn ?? true),
          ],
        }),
      [`GET /workflows/${WF}`]: () => json(200, withSecrets()),
      'GET /secrets': () =>
        json(200, {
          secrets: [
            secret('STRIPE_KEY'),
            secret('STRIPE_KEY_ACME'),
            secret('CRM_ACME'),
            secret('OLD_KEY', null),
          ],
        }),
      ...options.routes,
    },
  });
  return { ...view, user: userEvent.setup() };
}

const puts = (calls: Recorded[]) =>
  calls.filter((c) => c.method === 'PUT' && c.path.includes('/secret-bindings/'));

describe('tenant secrets on a workflow (REQ-384)', () => {
  it('REQ-384: lists each tenant’s bindings and saves a tenant’s whole map from the names the workflow references', async () => {
    let tenants: TenantSecretBindings[] = [
      {
        tenant: 'acme',
        bindings: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
        updated_at: AT,
        updated_by: 'user:usr_1',
      },
    ];
    const { user, calls } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () => json(200, { tenants }),
        [`PUT /workflows/${WF}/secret-bindings/globex`]: () => {
          tenants = [
            ...tenants,
            {
              tenant: 'globex',
              bindings: { CRM_TOKEN: 'CRM_ACME' },
              updated_at: AT,
              updated_by: 'user:usr_1',
            },
          ];
          return json(200, { tenants });
        },
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    const table = await within(section).findByRole('table');
    expect(within(table).getByRole('rowheader', { name: 'acme' })).toBeInTheDocument();
    expect(within(table).getByText('STRIPE_KEY_ACME')).toBeInTheDocument();
    // One picker per referenced name, sorted; a malformed reference is not a name.
    expect(
      within(section)
        .getAllByRole('combobox')
        .map((p) => p.closest('label')?.firstChild?.textContent),
    ).toEqual(['Sends for CRM_TOKEN', 'Sends for STRIPE_KEY']);
    // Only secrets with an active version can be picked.
    const crm = within(section).getByRole('combobox', { name: 'Sends for CRM_TOKEN' });
    expect(within(crm).queryByRole('option', { name: 'OLD_KEY' })).toBeNull();
    await user.type(within(section).getByRole('textbox', { name: 'Tenant' }), 'globex');
    await user.selectOptions(crm, 'CRM_ACME');
    await user.click(within(section).getByRole('button', { name: 'Save tenant secrets' }));
    expect(await within(section).findByText('Saved the bindings for globex.')).toBeInTheDocument();
    expect(JSON.parse(puts(calls)[0]?.body ?? 'null')).toEqual({
      bindings: { CRM_TOKEN: 'CRM_ACME' },
    });
    expect(await within(section).findByRole('rowheader', { name: 'globex' })).toBeInTheDocument();
    expect(await axeViolations(section)).toEqual([]);
  });

  it('REQ-384: Edit loads a tenant’s map, and clearing every name removes the tenant after a confirm', async () => {
    const { user, calls } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () =>
          json(200, {
            tenants: [
              {
                tenant: 'acme',
                bindings: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
                updated_at: AT,
                updated_by: 'user:usr_1',
              },
            ],
          }),
        [`PUT /workflows/${WF}/secret-bindings/acme`]: () => json(200, { tenants: [] }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    await user.click(await within(section).findByRole('button', { name: /^Edit ?acme$/ }));
    const tenant = within(section).getByRole('textbox', { name: 'Tenant' });
    expect(tenant).toHaveValue('acme');
    expect(tenant).toHaveFocus();
    const stripe = within(section).getByRole('combobox', { name: 'Sends for STRIPE_KEY' });
    expect(stripe).toHaveValue('STRIPE_KEY_ACME');
    await user.selectOptions(stripe, '');
    await user.click(within(section).getByRole('button', { name: 'Save tenant secrets' }));
    // Removing a tenant asks first; nothing is sent until it's confirmed.
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove acme’s secrets?' });
    expect(puts(calls)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(section).findByText('Removed the bindings for acme.')).toBeInTheDocument();
    expect(JSON.parse(puts(calls)[0]?.body ?? 'null')).toEqual({ bindings: {} });
    expect(within(section).getByRole('textbox', { name: 'Tenant' })).toHaveValue('');
  });

  it('REQ-384: refuses a malformed tenant before calling the api and shows the api’s refusal', async () => {
    const { user, calls } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () => json(200, { tenants: [] }),
        [`PUT /workflows/${WF}/secret-bindings/acme`]: () =>
          apiError(422, 'secret_missing', 'STRIPE_KEY_ACME has no active version'),
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    expect(
      await within(section).findByText('No tenant has its own secrets on this workflow.'),
    ).toBeInTheDocument();
    const tenant = within(section).getByRole('textbox', { name: 'Tenant' });
    await user.type(tenant, 'Acme Corp');
    await user.click(within(section).getByRole('button', { name: 'Save tenant secrets' }));
    expect(within(section).getByRole('alert')).toHaveTextContent(/lower case letters/);
    expect(puts(calls)).toEqual([]);
    await user.clear(tenant);
    await user.type(tenant, 'acme');
    await user.selectOptions(
      within(section).getByRole('combobox', { name: 'Sends for STRIPE_KEY' }),
      'STRIPE_KEY_ACME',
    );
    await user.click(within(section).getByRole('button', { name: 'Save tenant secrets' }));
    expect(
      await within(section).findByText(/STRIPE_KEY_ACME has no active version/),
    ).toBeInTheDocument();
  });

  it('REQ-384: typing a listed tenant starts from its map, and a new tenant needs at least one pick', async () => {
    const { user, calls } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () =>
          json(200, {
            tenants: [
              {
                tenant: 'acme',
                bindings: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
                updated_at: AT,
                updated_by: 'user:usr_1',
              },
            ],
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    const tenant = await within(section).findByRole('textbox', { name: 'Tenant' });
    await user.type(tenant, 'acme');
    expect(within(section).getByRole('combobox', { name: 'Sends for STRIPE_KEY' })).toHaveValue(
      'STRIPE_KEY_ACME',
    );
    // Typing on past a listed name leaves its map behind.
    await user.type(tenant, '-eu');
    expect(within(section).getByRole('combobox', { name: 'Sends for STRIPE_KEY' })).toHaveValue('');
    await user.clear(tenant);
    await user.type(tenant, 'newco');
    // acme binds STRIPE_KEY, so leaving it unbound for newco would get newco's runs refused.
    const stripe = within(section).getByRole('combobox', { name: 'Sends for STRIPE_KEY' });
    expect(
      within(stripe).getByRole('option', { name: 'Not bound (runs are refused)' }),
    ).toBeInTheDocument();
    expect(
      within(section)
        .getByRole('combobox', { name: 'Sends for CRM_TOKEN' })
        .querySelector('option[value=""]')?.textContent,
    ).toBe('Workspace secret CRM_TOKEN');
    await user.selectOptions(stripe, '');
    await user.click(within(section).getByRole('button', { name: 'Save tenant secrets' }));
    expect(within(section).getByRole('alert')).toHaveTextContent(
      'Pick at least one secret for newco.',
    );
    expect(puts(calls)).toEqual([]);
  });

  it('REQ-384: unsaved picks for a listed tenant survive a typo in its name, and a new tenant still starts blank', async () => {
    const { user } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () =>
          json(200, {
            tenants: [
              {
                tenant: 'acme',
                bindings: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
                updated_at: AT,
                updated_by: 'user:usr_1',
              },
            ],
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    const tenant = await within(section).findByRole('textbox', { name: 'Tenant' });
    const crm = () => within(section).getByRole('combobox', { name: 'Sends for CRM_TOKEN' });
    await user.type(tenant, 'acme');
    await user.selectOptions(crm(), 'CRM_ACME');
    await user.type(tenant, '{Backspace}');
    expect(crm()).toHaveValue('');
    await user.type(tenant, 'e');
    expect(crm()).toHaveValue('CRM_ACME');
    expect(within(section).getByRole('combobox', { name: 'Sends for STRIPE_KEY' })).toHaveValue(
      'STRIPE_KEY_ACME',
    );
    await user.clear(tenant);
    await user.type(tenant, 'newco');
    expect(crm()).toHaveValue('');
  });

  it('REQ-384: a save updates the list from the PUT answer without reading it again', async () => {
    const { user, calls } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () => json(200, { tenants: [] }),
        [`PUT /workflows/${WF}/secret-bindings/globex`]: () =>
          json(200, {
            tenants: [
              {
                tenant: 'globex',
                bindings: { CRM_TOKEN: 'CRM_ACME' },
                updated_at: AT,
                updated_by: 'user:usr_1',
              },
            ],
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    await user.type(await within(section).findByRole('textbox', { name: 'Tenant' }), 'globex');
    await user.selectOptions(
      within(section).getByRole('combobox', { name: 'Sends for CRM_TOKEN' }),
      'CRM_ACME',
    );
    await user.click(within(section).getByRole('button', { name: 'Save tenant secrets' }));
    expect(await within(section).findByRole('rowheader', { name: 'globex' })).toBeInTheDocument();
    const reads = calls.filter(
      (c) => c.method === 'GET' && c.path === `/workflows/${WF}/secret-bindings`,
    );
    expect(reads).toHaveLength(1);
  });

  it('REQ-384: the tenant secrets sit above the audit history', async () => {
    openWorkflow({
      routes: { [`GET /workflows/${WF}/secret-bindings`]: () => json(200, { tenants: [] }) },
    });
    const tenants = await screen.findByRole('heading', { level: 2, name: 'Tenant secrets' });
    const history = await screen.findByRole('heading', { level: 2, name: 'Audit history' });
    expect(
      tenants.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('REQ-384: a bound secret without an active version stays visible in its picker', async () => {
    const { user } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () =>
          json(200, {
            tenants: [
              {
                tenant: 'acme',
                bindings: { STRIPE_KEY: 'OLD_KEY' },
                updated_at: AT,
                updated_by: 'user:usr_1',
              },
            ],
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    await user.click(await within(section).findByRole('button', { name: /^Edit ?acme$/ }));
    const stripe = within(section).getByRole('combobox', { name: 'Sends for STRIPE_KEY' });
    expect(stripe).toHaveValue('OLD_KEY');
    expect(
      within(stripe).getByRole('option', { name: 'OLD_KEY (no active version)', selected: true }),
    ).toBeInTheDocument();
  });

  it('REQ-384: without secrets:manage the bindings stay readable and no form is offered', async () => {
    const { calls } = openWorkflow({
      routes: {
        [`GET /workflows/${WF}/secret-bindings`]: () =>
          json(200, {
            tenants: [
              {
                tenant: 'acme',
                bindings: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
                updated_at: AT,
                updated_by: 'user:usr_1',
              },
            ],
          }),
        'GET /secrets': () => apiError(403, 'forbidden', 'needs secrets:manage'),
      },
    });
    const section = await screen.findByRole('region', { name: 'Tenant secrets' });
    expect(
      await within(section).findByText('Only people who can manage secrets can change these.'),
    ).toBeInTheDocument();
    expect(within(section).getByRole('rowheader', { name: 'acme' })).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(within(section).queryByRole('textbox', { name: 'Tenant' })).toBeNull();
    expect(puts(calls)).toEqual([]);
    expect(await axeViolations(section)).toEqual([]);
  });

  it('REQ-384: the section and its read stay away with the flag off or outside production', async () => {
    for (const options of [{ bindingsOn: false }, { profile: 'graded' }]) {
      const { calls, unmount } = openWorkflow(options);
      await screen.findByRole('heading', { level: 1 });
      await screen.findByRole('heading', { name: 'Graph' });
      expect(screen.queryByRole('region', { name: 'Tenant secrets' })).toBeNull();
      expect(calls.some((c) => c.path.includes('/secret-bindings'))).toBe(false);
      unmount();
    }
  });
});

describe('API keys carry a tenant (REQ-384)', () => {
  const key = (over: Record<string, unknown> = {}) => ({
    id: 'key_1',
    name: 'Acme backend',
    prefix: 'rk_live_ab12',
    scopes: ['runs:write'],
    created_at: AT,
    last_used_at: null,
    expires_at: null,
    revoked_at: null,
    ...over,
  });

  function openKeys(bindingsOn: boolean) {
    const view = renderSignedIn({
      hash: '#/settings/admin/api-keys',
      routes: {
        'GET /ops/flags': () =>
          json(200, {
            profile: 'production',
            flags: [flag('RELAY_SECRETS', true), flag('RELAY_SECRET_BINDINGS', bindingsOn)],
          }),
        'GET /api-keys': () => json(200, { api_keys: [key({ tenant: 'acme' })] }),
        'POST /api-keys': () =>
          json(201, { ...key({ id: 'key_2', tenant: 'globex' }), key: 'rk_live_secret' }),
      },
    });
    return { ...view, user: userEvent.setup() };
  }

  it('REQ-384: creates a key for a tenant and shows each key’s tenant', async () => {
    const { user, calls } = openKeys(true);
    expect(await screen.findByText('acme')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Key name' }), 'Globex backend');
    await user.type(
      screen.getByRole('textbox', { name: 'Tenant (optional, can’t be changed later)' }),
      'globex',
    );
    await user.click(screen.getByRole('checkbox', { name: 'runs:write' }));
    const form = screen.getByRole('button', { name: 'Create API key' }).closest('form');
    if (form === null) throw new Error('no form');
    expect(await axeViolations(form)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    expect(await screen.findByRole('heading', { name: 'API key created' })).toBeInTheDocument();
    const post = calls.find((c) => c.method === 'POST' && c.path === '/api-keys');
    expect(JSON.parse(post?.body ?? 'null')).toEqual({
      name: 'Globex backend',
      scopes: ['runs:write'],
      tenant: 'globex',
    });
  });

  it('REQ-384: refuses a malformed tenant, and has no tenant field with the flag off', async () => {
    const on = openKeys(true);
    await screen.findByText('acme');
    await on.user.type(screen.getByRole('textbox', { name: 'Key name' }), 'Bad');
    await on.user.type(
      screen.getByRole('textbox', { name: 'Tenant (optional, can’t be changed later)' }),
      'Not OK',
    );
    await on.user.click(screen.getByRole('checkbox', { name: 'runs:write' }));
    await on.user.click(screen.getByRole('button', { name: 'Create API key' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/lower case letters/);
    expect(on.calls.some((c) => c.method === 'POST')).toBe(false);
    on.unmount();
    openKeys(false);
    await screen.findByRole('button', { name: 'Create API key' });
    expect(screen.queryByRole('textbox', { name: /^Tenant/ })).toBeNull();
  });
});
