// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ValidateResponse } from '@relay/contract';
import { json, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };

/** The triage seed with notify_support swapped for an http_request through the `crm` connection. */
function withConnectionStep(url = 'https://crm.example.test/notes') {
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
              params: {
                method: 'POST',
                url,
                headers: { Authorization: { $connection: 'crm' } },
                body: { note: 'hello' },
              },
              next: null,
            }
          : n,
      ),
    },
  };
}

async function openBuilder(
  workflow: ReturnType<typeof withConnectionStep>,
  extra: Record<string, Responder> = {},
) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, CLEAN),
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_CONNECTIONS',
              value: true,
              source: 'env',
              graded: 'forced_off',
              description: 'connections',
            },
          ],
        }),
      ...extra,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, canvas, user: userEvent.setup() };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const declared =
  (support: string): Responder =>
  () =>
    json(200, { connections: [{ name: 'crm', idempotency: support }] });

describe('idempotency support badge (REQ-480)', () => {
  it('REQ-480: side-effect cards show their badge from the node type or the connection declaration, and other steps show none', async () => {
    const { canvas } = await openBuilder(withConnectionStep(), {
      'GET /catalog/connections': declared('not_honoured'),
    });
    expect(await within(card(canvas, 'notify_support')).findByText('May repeat')).toBeVisible();
    expect(within(card(canvas, 'issue_refund')).getByText('Sent once')).toBeVisible();
    expect(within(card(canvas, 'notify_customer')).getByText('Sent once')).toBeVisible();
    // The words on the card are in its accessible name too (WCAG 2.5.3).
    expect(card(canvas, 'notify_support')).toHaveAccessibleName(/May repeat/);
    expect(card(canvas, 'issue_refund')).toHaveAccessibleName(/Sent once/);
    for (const id of ['classify', 'route', 'refund_gate'])
      expect(card(canvas, id).querySelector('[data-idempotency]')).toBeNull();
  });

  it('REQ-480: with no declarations route the connection step is unknown, never sent once', async () => {
    const { canvas, calls } = await openBuilder(withConnectionStep());
    expect(
      await within(card(canvas, 'notify_support')).findByText('May repeat, not known'),
    ).toBeVisible();
    expect(calls.some((c) => c.path === '/catalog/connections')).toBe(true);
  });

  it('REQ-480: with RELAY_CONNECTIONS off the builder never asks for declarations', async () => {
    const { canvas, calls } = await openBuilder(withConnectionStep(), {
      'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
    });
    expect(
      await within(card(canvas, 'notify_support')).findByText('May repeat, not known'),
    ).toBeVisible();
    expect(calls.some((c) => c.path === '/catalog/connections')).toBe(false);
  });

  it('REQ-480: a vendor preset decides a literal Slack URL', async () => {
    const { canvas } = await openBuilder(
      withConnectionStep('https://hooks.slack.com/services/T0/B0/x'),
      { 'GET /catalog/connections': declared('honoured') },
    );
    expect(await within(card(canvas, 'notify_support')).findByText('May repeat')).toBeVisible();
  });

  it('REQ-480: the step inspector says where the badge comes from and what a retry does', async () => {
    const { canvas, user } = await openBuilder(withConnectionStep(), {
      'GET /catalog/connections': declared('honoured'),
    });
    await within(card(canvas, 'notify_support')).findByText('Sent once');
    card(canvas, 'notify_support').focus();
    await user.keyboard('{Enter}');
    const note = await screen.findByRole('region', { name: 'Repeat safety' });
    expect(note).toHaveTextContent('An admin declared that the target behind the connection crm');
    expect(note).toHaveTextContent('the target acts once');

    card(canvas, 'classify').focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { name: 'Step classify' });
    expect(screen.queryByRole('region', { name: 'Repeat safety' })).toBeNull();
  });

  it('REQ-480: the publish dialog lists the side-effect steps, those that may repeat first', async () => {
    const { user } = await openBuilder(withConnectionStep(), {
      'GET /catalog/connections': declared('unknown'),
    });
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    const list = within(dialog).getByRole('region', {
      name: 'Steps that change things outside Relay',
    });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'notify_support: May repeat, not known',
      'issue_refund: Sent once',
      'notify_customer: Sent once',
    ]);
  });
});

/** The triage seed with notify_support swapped for an imported operation pinned at version 3. */
function withOperationStep(method = 'POST') {
  const wf = workflowFor(WF);
  return {
    ...wf,
    definition: {
      ...wf.definition,
      nodes: wf.definition.nodes.map((n) =>
        n.id === 'notify_support'
          ? {
              id: n.id,
              type: 'call_operation',
              params: { integration: 'stripe', version: 3, operation: 'PostCharges', method },
              next: null,
            }
          : n,
      ),
    },
  };
}

const OPERATION_PATH = 'GET /integrations/stripe/operations/PostCharges?version=3';
const pinned = (): Response =>
  json(200, {
    id: 'PostCharges',
    name: 'PostCharges',
    method: 'post',
    path: '/v1/charges',
    tags: [],
    integration: 'stripe',
    version: 3,
    servers: ['{region}.example.test', 'https://api.stripe.com/'],
    security: [],
    auth_schemes: [],
    params_schema: { type: 'object', properties: {} },
    output_schema: true,
    params_check: {},
    output_check: {},
    defs: {},
  });

describe('idempotency badge for imported operations (REQ-494)', () => {
  it("REQ-494: the pinned operation's server picks the vendor preset", async () => {
    const { canvas, calls } = await openBuilder(withOperationStep(), {
      [OPERATION_PATH]: pinned,
    });
    expect(await within(card(canvas, 'notify_support')).findByText('Sent once')).toBeVisible();
    expect(calls.filter((c) => c.path.startsWith('/integrations/')).length).toBe(1);
  });

  it('REQ-494: an operation that fails to read is never sent once', async () => {
    const { canvas, calls } = await openBuilder(withOperationStep());
    // Checked once the read has failed, so a fallback server on error would show here.
    await waitFor(() => {
      expect(calls.some((c) => c.path === OPERATION_PATH.slice(4))).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(
      await within(card(canvas, 'notify_support')).findByText('May repeat, not known'),
    ).toBeVisible();
  });

  it('REQ-494: a read operation has no badge', async () => {
    const { canvas } = await openBuilder(withOperationStep('GET'), { [OPERATION_PATH]: pinned });
    await within(canvas).findByText('notify_support');
    expect(card(canvas, 'notify_support').querySelector('[data-idempotency]')).toBeNull();
  });
});
