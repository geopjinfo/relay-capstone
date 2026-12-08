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

const summary = (id: string, method: 'get' | 'post', path: string, tags: string[]) => ({
  id,
  name: id,
  method,
  path,
  tags,
});
const OPERATIONS = [
  summary('ListCharges', 'get', '/v1/charges', ['charges']),
  summary('PostCustomerCharge', 'post', '/v1/customers/{customer}/charges', ['charges']),
  summary('GetCustomer', 'get', '/v1/customers/{customer}', ['customers']),
];
const detail =
  (version: number): Responder =>
  () =>
    json(200, {
      name: 'stripe',
      current_version: version,
      title: 'Stripe',
      api_version: '2026-01-01',
      operation_count: OPERATIONS.length,
      updated_at: '2026-12-07T00:00:00Z',
      openapi: '3.1.0',
      source_url: null,
      servers: ['https://api.stripe.com/'],
      auth_schemes: [],
      operations: OPERATIONS,
      skipped: [],
      warnings: [],
      versions: [],
    });
const LIST: Responder = () =>
  json(200, {
    integrations: [
      {
        name: 'stripe',
        current_version: 3,
        title: 'Stripe',
        api_version: '2026-01-01',
        operation_count: 3,
        updated_at: '2026-12-07T00:00:00Z',
      },
    ],
  });
const OPERATION: Responder = () =>
  json(200, {
    ...summary('PostCustomerCharge', 'post', '/v1/customers/{customer}/charges', ['charges']),
    integration: 'stripe',
    version: 3,
    servers: ['https://api.stripe.com/'],
    security: [],
    auth_schemes: [],
    params_schema: {
      type: 'object',
      properties: {
        path: { type: 'object', properties: { customer: { type: 'string' } } },
        body: { type: 'object' },
      },
    },
    output_schema: true,
    params_check: {},
    output_check: {},
    defs: {},
  });
const OPERATION_PATH = 'GET /integrations/stripe/operations/PostCustomerCharge?version=3';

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

describe('imported operation picker (REQ-494)', () => {
  it('REQ-494: picks an integration and searches its operations, pinning the current version in one edit', async () => {
    const { user, form, latest } = await openStep(
      withStep({ path: { customer: '{{trigger.body.customer}}', gone: 'x' }, body: { amount: 5 } }),
      {
        'GET /integrations': LIST,
        'GET /integrations/stripe': detail(3),
        [OPERATION_PATH]: OPERATION,
      },
    );
    // The pin is chosen, never typed.
    expect(within(form).queryByRole('textbox', { name: 'Operation' })).toBeNull();
    await user.selectOptions(
      await within(form).findByRole('combobox', { name: 'Integration' }),
      'stripe',
    );
    await user.type(
      await within(form).findByRole('searchbox', { name: 'Search operations' }),
      'post charge',
    );
    const list = within(form).getByRole('list', { name: 'Operations' });
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(await axeViolations(form)).toEqual([]);
    await user.click(within(list).getByRole('button', { name: /PostCustomerCharge/ }));

    await within(form).findByRole('button', { name: 'Change operation' });
    expect(form).toHaveTextContent('From stripe, version 3.');
    await latest((d) => {
      expect(step(d)?.params).toEqual({
        integration: 'stripe',
        version: 3,
        operation: 'PostCustomerCharge',
        method: 'POST',
        // Values the operation still takes stay; the rest go, as publish would refuse them.
        path: { customer: '{{trigger.body.customer}}' },
        body: { amount: 5 },
      });
    });
  });

  it('REQ-494: a pinned step names its operation and says when a newer import exists', async () => {
    const { form } = await openStep(
      withStep({
        integration: 'stripe',
        version: 3,
        operation: 'PostCustomerCharge',
        method: 'POST',
      }),
      { 'GET /integrations/stripe': detail(4), [OPERATION_PATH]: OPERATION },
    );
    await within(form).findByText('/v1/customers/{customer}/charges');
    await userEvent.setup().click(within(form).getByRole('button', { name: 'Change operation' }));
    expect(await within(form).findByRole('heading', { name: 'Choose an operation' })).toHaveFocus();
    await userEvent
      .setup()
      .click(within(form).getByRole('button', { name: 'Keep the current operation' }));
    expect(within(form).getByRole('heading', { name: 'Operation' })).toHaveFocus();
    await waitFor(() => {
      expect(form).toHaveTextContent('From stripe, version 3. Version 4 is the latest import.');
    });
  });

  it('REQ-494: a pinned operation that is gone says publish will refuse it', async () => {
    const { form } = await openStep(
      withStep({
        integration: 'stripe',
        version: 3,
        operation: 'PostCustomerCharge',
        method: 'POST',
      }),
      {},
    );
    expect(await within(form).findByText(/This operation couldn’t be read/)).toBeVisible();
  });

  it('REQ-494: with nothing imported the picker says how a spec is imported', async () => {
    const { form } = await openStep(withStep({}), {
      'GET /integrations': () => json(200, { integrations: [] }),
    });
    expect(await within(form).findByText(/No integrations are imported yet/)).toHaveTextContent(
      'PUT /integrations/{name}',
    );
  });

  it('REQ-494: a pick whose operation read fails changes nothing and says so', async () => {
    const { user, form, calls } = await openStep(withStep({ body: { amount: 5 } }), {
      'GET /integrations': LIST,
      'GET /integrations/stripe': detail(3),
    });
    await user.selectOptions(
      await within(form).findByRole('combobox', { name: 'Integration' }),
      'stripe',
    );
    const list = await within(form).findByRole('list', { name: 'Operations' });
    await user.click(within(list).getByRole('button', { name: /PostCustomerCharge/ }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('nothing changed');
    expect(within(form).queryByRole('button', { name: 'Change operation' })).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/integrations/stripe/operations/'))).toBe(true);
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('REQ-494: one Undo takes a whole pick back, and focus moves to the new view', async () => {
    const { user, form, latest } = await openStep(withStep({ body: { amount: 5 } }), {
      'GET /integrations': LIST,
      'GET /integrations/stripe': detail(3),
      [OPERATION_PATH]: OPERATION,
    });
    await user.selectOptions(
      await within(form).findByRole('combobox', { name: 'Integration' }),
      'stripe',
    );
    const list = await within(form).findByRole('list', { name: 'Operations' });
    await user.click(within(list).getByRole('button', { name: /PostCustomerCharge/ }));
    await within(form).findByRole('button', { name: 'Change operation' });
    expect(within(form).getByRole('heading', { name: 'Operation' })).toHaveFocus();
    await latest((d) => {
      expect(step(d)?.params?.['operation']).toBe('PostCustomerCharge');
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    // The draft is back to one already checked, so the unpinned picker shows it.
    expect(await within(form).findByRole('heading', { name: 'Choose an operation' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
  });
});
