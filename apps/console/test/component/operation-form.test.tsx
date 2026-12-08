// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

const object = { type: 'object' };
// Shaped as `GET /catalog` derives it (REQ-311), trimmed to what these tests read.
const CALL_OPERATION: CatalogNode = {
  type: 'call_operation',
  source: 'extension',
  description: null,
  side_effect: true,
  requires_approval: false,
  branches: [],
  params_schema: {
    type: 'object',
    properties: {
      integration: { type: 'string' },
      version: { type: 'number' },
      operation: { type: 'string' },
      method: { type: 'string', enum: ['GET', 'POST'] },
      path: object,
      query: object,
      body: object,
      auth: object,
    },
    required: ['integration', 'version', 'operation', 'method'],
    additionalProperties: false,
  },
  templatable: ['path', 'query', 'body'],
  output_schema: null,
  output_schema_param: null,
  ui: {
    name: 'Call an operation',
    description: '.',
    icon: 'plug',
    category: 'app',
    fields: {
      integration: { label: 'Integration' },
      version: { label: 'Version' },
      operation: { label: 'Operation' },
      method: { label: 'Method' },
      path: { label: 'Path values', widget: 'json' },
      query: { label: 'Query values', widget: 'json' },
      body: { label: 'Body', widget: 'json' },
      auth: { label: 'Auth', widget: 'json' },
    },
  },
};

function withStep(params: Record<string, unknown>) {
  const wf = workflowFor(WF);
  return {
    ...wf,
    definition: {
      ...wf.definition,
      nodes: wf.definition.nodes.map((n) =>
        n.id === 'notify_support' ? { id: n.id, type: 'call_operation', params, next: null } : n,
      ),
    },
  };
}

const PIN = { integration: 'stripe', version: 3, operation: 'PostCustomerCharge', method: 'POST' };
const OPERATION_PATH = 'GET /integrations/stripe/operations/PostCustomerCharge?version=3';
const SCHEMES = [
  { name: 'bearerAuth', scheme: { kind: 'bearer', connection_types: ['bearer'] } },
  {
    name: 'apiKey',
    scheme: { kind: 'api_key', connection_types: ['api_key'], header: 'x-api-key' },
  },
];

function operation(over: Record<string, unknown> = {}): Responder {
  return () =>
    json(200, {
      id: 'PostCustomerCharge',
      name: 'PostCustomerCharge',
      method: 'post',
      path: '/v1/customers/{customer}/charges',
      tags: [],
      integration: 'stripe',
      version: 3,
      servers: ['https://api.stripe.com/'],
      security: [['bearerAuth'], ['apiKey']],
      auth_schemes: SCHEMES,
      params_schema: {
        type: 'object',
        properties: {
          path: {
            type: 'object',
            properties: { customer: { type: 'string', description: 'the customer id' } },
            required: ['customer'],
          },
          query: {
            type: 'object',
            properties: {
              limit: { type: 'integer' },
              amount: { type: 'number' },
              sort: { type: 'string', enum: ['asc', 'desc'] },
            },
          },
          body: { type: 'object' },
        },
        required: ['path'],
      },
      output_schema: true,
      params_check: {},
      output_check: {},
      defs: {},
      ...over,
    });
}

const FLAGS_ON: Responder = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_CONNECTIONS',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'c',
      },
    ],
  });
const CONNECTIONS: Responder = () =>
  json(200, {
    connections: [
      { name: 'stripe_live', idempotency: 'honoured', type: 'bearer' },
      { name: 'stripe_key', idempotency: 'unknown', type: 'api_key' },
      { name: 'crm', idempotency: 'unknown', type: 'basic' },
    ],
  });

async function openStep(workflow: ReturnType<typeof withStep>, routes: Record<string, Responder>) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      'GET /catalog': () => json(200, { nodes: [CALL_OPERATION], triggers: [] }),
      'POST /workflows/validate': () =>
        json(200, { valid: true, errors: [], warnings: [], lint: [] }),
      ...routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const user = userEvent.setup();
  const found = canvas.querySelector('[data-id="notify_support"]');
  if (!(found instanceof HTMLElement)) throw new Error('no notify_support card');
  found.focus();
  await user.keyboard('{Enter}');
  const form = await screen.findByRole('region', { name: /^Settings/ });
  const latest = async (check: (d: WorkflowDefinition) => void) => {
    await waitFor(
      () => {
        const sent = view.calls.filter((c) => c.path === '/workflows/validate').at(-1)?.body;
        const parsed: unknown = JSON.parse(sent ?? 'null');
        if (typeof parsed !== 'object' || parsed === null) throw new Error('nothing checked yet');
        check({ ...workflow.definition, ...parsed });
      },
      { timeout: 3_000 },
    );
  };
  return { ...view, user, form, latest };
}

const step = (d: WorkflowDefinition) => d.nodes.find((n) => n.id === 'notify_support');

describe('imported operation form (REQ-494)', () => {
  it("REQ-494: draws one field per operation parameter and stores each as its check's type", async () => {
    const { user, form, latest } = await openStep(withStep({ ...PIN }), {
      [OPERATION_PATH]: operation(),
    });
    const customer = await within(form).findByRole('textbox', { name: 'Path: customer' });
    expect(customer).toBeRequired();
    expect(within(form).getByText('the customer id')).toBeVisible();
    expect(within(form).getByRole('combobox', { name: 'Query: sort' })).toBeVisible();
    // The per-parameter fields replace the plain JSON ones; the body stays JSON.
    expect(within(form).queryByRole('textbox', { name: 'Path values' })).toBeNull();
    expect(within(form).queryByRole('textbox', { name: 'Auth' })).toBeNull();
    expect(within(form).getByRole('textbox', { name: 'Body' })).toBeVisible();
    await user.type(customer, 'cus_1');
    await user.type(within(form).getByRole('textbox', { name: 'Query: limit' }), '25');
    // A decimal keeps its typed text while it passes through a whole number.
    const amount = within(form).getByRole('textbox', { name: 'Query: amount' });
    await user.type(amount, '1.05');
    expect(amount).toHaveValue('1.05');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Query: sort' }), 'desc');
    await latest((d) => {
      expect(step(d)?.params).toEqual({
        ...PIN,
        path: { customer: 'cus_1' },
        query: { limit: 25, amount: 1.05, sort: 'desc' },
      });
    });
    expect(await axeViolations(form)).toEqual([]);
  });

  it('REQ-494: an operation that takes no body shows no body field', async () => {
    const { form } = await openStep(withStep({ ...PIN }), {
      [OPERATION_PATH]: operation({
        params_schema: { type: 'object', properties: {} },
        security: [],
      }),
    });
    expect(await within(form).findByText('This operation needs no credentials.')).toBeVisible();
    expect(within(form).queryByRole('textbox', { name: 'Body' })).toBeNull();
  });

  it('REQ-494: offers only connections of a type that carries the chosen scheme, one header each', async () => {
    const { user, form, latest } = await openStep(withStep({ ...PIN }), {
      [OPERATION_PATH]: operation(),
      'GET /ops/flags': FLAGS_ON,
      'GET /catalog/connections': CONNECTIONS,
    });
    const bearer = await within(form).findByRole('combobox', {
      name: 'bearerAuth (Authorization header)',
    });
    await waitFor(() => {
      expect(
        within(bearer)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(['No connection', 'stripe_live']);
    });
    await user.selectOptions(bearer, 'stripe_live');
    await latest((d) => {
      expect(step(d)?.params?.['auth']).toEqual({ Authorization: { $connection: 'stripe_live' } });
    });
    // Switching alternatives clears the other's header, so the call is never signed twice.
    await user.click(within(form).getByRole('radio', { name: 'apiKey' }));
    const key = within(form).getByRole('combobox', { name: 'apiKey (x-api-key header)' });
    await user.selectOptions(key, 'stripe_key');
    await latest((d) => {
      expect(step(d)?.params?.['auth']).toEqual({ 'x-api-key': { $connection: 'stripe_key' } });
    });
  });

  it('REQ-494: says when credentials are needed but connections are off, or unknown', async () => {
    const off = await openStep(withStep({ ...PIN }), { [OPERATION_PATH]: operation() });
    expect(await within(off.form).findByText(/connections are off/)).toBeVisible();
    off.unmount();
    const unknown = await openStep(withStep({ ...PIN }), {
      [OPERATION_PATH]: operation({ security: undefined, auth_schemes: null }),
    });
    expect(
      await within(unknown.form).findByText(/imported before credentials were recorded/),
    ).toBeVisible();
  });

  it('REQ-494: the chooser shows the alternative the auth already fills', async () => {
    const { form } = await openStep(
      withStep({ ...PIN, auth: { 'X-Api-Key': { $connection: 'stripe_key' } } }),
      {
        [OPERATION_PATH]: operation(),
        'GET /ops/flags': FLAGS_ON,
        'GET /catalog/connections': CONNECTIONS,
      },
    );
    const key = await within(form).findByRole('combobox', { name: 'apiKey (x-api-key header)' });
    expect(within(form).getByRole('radio', { name: 'apiKey' })).toBeChecked();
    await waitFor(() => {
      expect(key).toHaveDisplayValue('stripe_key');
    });
    expect(within(form).queryByRole('textbox', { name: 'Auth' })).toBeNull();
  });

  it('REQ-494: credentials the chooser cannot draw stay visible as JSON', async () => {
    const { form } = await openStep(
      withStep({ ...PIN, auth: { Authorization: { $connection: 'old' } } }),
      { [OPERATION_PATH]: operation({ security: undefined, auth_schemes: null }) },
    );
    await within(form).findByText(/imported before credentials were recorded/);
    expect(within(form).getByRole('textbox', { name: 'Auth' })).toHaveValue(
      JSON.stringify({ Authorization: { $connection: 'old' } }, null, 2),
    );
  });

  it('REQ-494: says when no connection type can carry the scheme', async () => {
    const { form } = await openStep(withStep({ ...PIN }), {
      [OPERATION_PATH]: operation({ security: null }),
    });
    expect(
      await within(form).findByText(/needs credentials no connection type can carry/),
    ).toBeVisible();
  });

  it('REQ-494: alternatives that share a header can still be switched', async () => {
    const { user, form, latest } = await openStep(
      withStep({ ...PIN, auth: { Authorization: { $connection: 'stripe_live' } } }),
      {
        [OPERATION_PATH]: operation({
          security: [['bearerAuth'], ['basicAuth']],
          auth_schemes: [
            SCHEMES[0],
            { name: 'basicAuth', scheme: { kind: 'basic', connection_types: ['basic'] } },
          ],
        }),
        'GET /ops/flags': FLAGS_ON,
        'GET /catalog/connections': CONNECTIONS,
      },
    );
    await user.click(await within(form).findByRole('radio', { name: 'basicAuth' }));
    expect(within(form).getByRole('radio', { name: 'basicAuth' })).toBeChecked();
    const basic = within(form).getByRole('combobox', { name: 'basicAuth (Authorization header)' });
    await user.selectOptions(basic, 'crm');
    await latest((d) => {
      expect(step(d)?.params?.['auth']).toEqual({ Authorization: { $connection: 'crm' } });
    });
  });

  it('REQ-494: a credential that is not a connection reference stays visible as JSON', async () => {
    const { form } = await openStep(withStep({ ...PIN, auth: { Authorization: 'Bearer x' } }), {
      [OPERATION_PATH]: operation(),
      'GET /ops/flags': FLAGS_ON,
      'GET /catalog/connections': CONNECTIONS,
    });
    await within(form).findByRole('combobox', { name: 'bearerAuth (Authorization header)' });
    expect(within(form).getByRole('textbox', { name: 'Auth' })).toBeVisible();
  });
});
