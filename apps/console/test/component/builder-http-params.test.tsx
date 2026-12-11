// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkflowDefinition, type CatalogNode } from '@relay/contract';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

// The JSON view is a remembered preference; clearing it keeps each test starting on the form.
afterEach(() => {
  window.localStorage.removeItem('relay.builder.json_view');
});

// The pack's http_request as the catalog lists it: none of the production-only params.
const HTTP: CatalogNode = {
  type: 'http_request',
  source: 'pack',
  description: null,
  side_effect: true,
  requires_approval: false,
  branches: [],
  params_schema: {
    type: 'object',
    properties: { method: { type: 'string', enum: ['GET', 'POST'] }, url: { type: 'string' } },
    required: ['method', 'url'],
    additionalProperties: false,
  },
  templatable: ['url'],
  output_schema: null,
  output_schema_param: null,
  ui: {
    name: 'Call an API',
    description: 'Call an API.',
    icon: 'globe',
    category: 'app',
    fields: { method: { label: 'Method', widget: 'select' }, url: { label: 'URL' } },
  },
};

function withHttpStep(extra: Record<string, unknown> = {}) {
  const wf = workflowFor(WF);
  return {
    ...wf,
    definition: {
      ...wf.definition,
      nodes: wf.definition.nodes.map((n) =>
        n.id === 'notify_support'
          ? {
              id: n.id,
              type: 'http_request',
              params: { method: 'GET', url: 'https://api.example.test/orders', ...extra },
              next: null,
            }
          : n,
      ),
    },
  };
}

async function openBuilder(connectionsOn: boolean, extra: Record<string, unknown> = {}) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, withHttpStep(extra)),
      'GET /catalog': () => json(200, { nodes: [HTTP], triggers: [] }),
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_CONNECTIONS',
              value: connectionsOn,
              source: 'env',
              graded: 'forced_off',
              description: 'connections',
            },
          ],
        }),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const user = userEvent.setup();
  const target = canvas.querySelector('[data-id="notify_support"]');
  if (!(target instanceof HTMLElement)) throw new Error('no card notify_support');
  target.focus();
  await user.keyboard('{Enter}');
  const form = await screen.findByRole('region', { name: /^Settings/ });
  await within(form).findByRole('textbox', { name: 'URL' });
  return { ...view, form, user };
}

async function definitionParams(user: ReturnType<typeof userEvent.setup>) {
  const toggle = within(screen.getByRole('toolbar', { name: 'Edit' })).getByRole('button', {
    name: 'JSON',
  });
  await user.click(toggle);
  const box = screen.getByRole('textbox', { name: 'Definition JSON' });
  const { nodes } = WorkflowDefinition.parse(
    JSON.parse(box instanceof HTMLTextAreaElement ? box.value : ''),
  );
  const found = nodes.find((n) => n.id === 'notify_support');
  if (found?.params === undefined) throw new Error('no notify_support params in the definition');
  return found.params;
}

describe('builder http_request production-only params', () => {
  it('REQ-465: with connections on the step shows query, response fields and the size cap', async () => {
    const { form } = await openBuilder(true);
    expect(within(form).getByRole('textbox', { name: 'Query' })).toBeInTheDocument();
    expect(within(form).getByRole('textbox', { name: 'Response fields' })).toBeInTheDocument();
    expect(within(form).getByRole('textbox', { name: 'Largest response (bytes)' })).toBeVisible();
  });

  it('REQ-465: with connections off the step shows none of them', async () => {
    const { form } = await openBuilder(false);
    expect(within(form).getByRole('textbox', { name: 'URL' })).toBeInTheDocument();
    for (const name of ['Query', 'Response fields', 'Largest response (bytes)']) {
      expect(within(form).queryByRole('textbox', { name })).not.toBeInTheDocument();
    }
  });

  it('REQ-465: edits to the three fields land in the definition JSON', async () => {
    const { form, user } = await openBuilder(true);
    fireEvent.change(within(form).getByRole('textbox', { name: 'Query' }), {
      target: { value: '{"page": "{{trigger.body.page}}", "limit": 5}' },
    });
    fireEvent.change(within(form).getByRole('textbox', { name: 'Response fields' }), {
      target: { value: '{"order_id": "/data/id"}' },
    });
    await user.type(
      within(form).getByRole('textbox', { name: 'Largest response (bytes)' }),
      '2048',
    );
    expect(await definitionParams(user)).toMatchObject({
      method: 'GET',
      query: { page: '{{trigger.body.page}}', limit: 5 },
      response: { order_id: '/data/id' },
      max_response_bytes: 2048,
    });
  });

  it('REQ-465: a size cap outside 1 to 10 MiB, or not whole, shows the engine rule inline', async () => {
    const { form, user } = await openBuilder(true);
    const cap = within(form).getByRole('textbox', { name: 'Largest response (bytes)' });
    for (const bad of ['0', '10485761', '1.5']) {
      await user.clear(cap);
      await user.type(cap, bad);
      expect(cap).toHaveAttribute('aria-invalid', 'true');
      expect(
        within(form).getByText('max_response_bytes is a whole number from 1 to 10485760'),
      ).toBeInTheDocument();
    }
    await user.clear(cap);
    await user.type(cap, '10485760');
    expect(cap).toHaveAttribute('aria-invalid', 'false');
  });

  it('REQ-465: a response mapping with a bad field name or pointer shows the engine rule inline', async () => {
    const { form } = await openBuilder(true);
    const mapping = within(form).getByRole('textbox', { name: 'Response fields' });
    fireEvent.change(mapping, { target: { value: '{"Order": "/data/id"}' } });
    expect(mapping).toHaveAttribute('aria-invalid', 'true');
    expect(within(form).getByText(/^a field name starts with a lower-case letter/)).toBeVisible();
    fireEvent.change(mapping, { target: { value: '{"order_id": "data/id"}' } });
    expect(within(form).getByText(/^each field is a JSON Pointer/)).toBeVisible();
  });

  it('REQ-465: with connections off a step holding these params is still named as unlisted', async () => {
    const { form } = await openBuilder(false, { max_response_bytes: 10 });
    expect(
      within(form).getByText(
        "Publish refuses settings the catalog doesn't list for this step: max_response_bytes.",
      ),
    ).toBeInTheDocument();
  });

  it('REQ-465: a query holding templates still gets the engine rule inline', async () => {
    const { form } = await openBuilder(true);
    const query = within(form).getByRole('textbox', { name: 'Query' });
    fireEvent.change(query, { target: { value: '{"": "{{trigger.body.page}}"}' } });
    expect(query).toHaveAttribute('aria-invalid', 'true');
    expect(within(form).getByText('a query name can’t be empty')).toBeVisible();
    fireEvent.change(query, { target: { value: '{"page": ["{{trigger.body.page}}"]}' } });
    expect(query).toHaveAttribute('aria-invalid', 'true');
    expect(within(form).getByText(/^a query value is a string, number or boolean/)).toBeVisible();
    fireEvent.change(query, { target: { value: '{"page": "{{trigger.body.page}}"}' } });
    expect(query).toHaveAttribute('aria-invalid', 'false');
  });

  it('REQ-465: a size cap that is not a number is refused inline and never stored', async () => {
    const { form, user } = await openBuilder(true);
    const cap = within(form).getByRole('textbox', { name: 'Largest response (bytes)' });
    for (const bad of ['abc', '2kb', '1,024']) {
      // Whole text at once: typed key by key, a leading digit is a valid cap on its own.
      fireEvent.change(cap, { target: { value: bad } });
      expect(cap).toHaveAttribute('aria-invalid', 'true');
      expect(within(form).getByText('Largest response (bytes) must be a number.')).toBeVisible();
    }
    expect(await definitionParams(user)).not.toHaveProperty('max_response_bytes');
  });
});
