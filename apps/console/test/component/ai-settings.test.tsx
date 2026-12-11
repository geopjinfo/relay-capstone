// @vitest-environment jsdom
import '../support/dom.js';
import type { FlagName } from '@relay/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const ALL_ON: FlagName[] = [
  'RELAY_AI_GATEWAY',
  'RELAY_PROVIDER_CONNECTIONS',
  'RELAY_COST_LEDGER',
  'RELAY_AI_BUDGETS',
];

function flags(on: readonly FlagName[], profile: 'production' | 'graded' = 'production') {
  return () =>
    json(200, {
      profile,
      flags: on.map((name) => ({
        name,
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: name,
      })),
    });
}

const connection = {
  id: '6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e',
  provider: 'openai',
  baseUrl: 'https://api.example.com/v1',
  models: ['gpt-a', 'gpt-b'],
  enabled: false,
  keyLastFour: 'wxyz',
  keyFingerprint: 'a'.repeat(64),
};

const at = '2026-12-01T00:00:00.000Z';
const budgets = {
  month_start: at,
  budgets: [
    {
      scope: 'run',
      workflow_id: null,
      limit_micros: '250000',
      spent_micros: null,
      updated_at: at,
      updated_by: 'usr_a',
    },
    {
      scope: 'workspace',
      workflow_id: null,
      limit_micros: '100000000',
      spent_micros: '12345678',
      updated_at: at,
      updated_by: 'usr_a',
    },
  ],
};

function open(routes: Record<string, Responder>) {
  return renderSignedIn({
    hash: '#/settings/admin/ai',
    routes: {
      'GET /ops/flags': flags(ALL_ON),
      'GET /ai/connections': () => json(200, [connection]),
      'GET /ai/budgets': () => json(200, budgets),
      'GET /ai/routes': () => json(200, []),
      'GET /workflows': () => json(200, []),
      ...routes,
    },
  });
}

const aiCalls = (calls: Recorded[]) => calls.filter(({ path }) => path.startsWith('/ai/'));

describe('REQ-438: AI providers and budgets in Admin', () => {
  it('REQ-438: shows the AI group only with the gateway on, and calls nothing under /ai/ without it', async () => {
    const off = renderSignedIn({ hash: '#/settings/admin/ai' });
    expect(
      await screen.findByText(/AI providers and budgets are off for this deployment/),
    ).toBeInTheDocument();
    const nav = within(screen.getByRole('navigation', { name: 'Admin' }));
    expect(nav.queryByRole('heading', { name: 'AI' })).not.toBeInTheDocument();
    expect(aiCalls(off.calls)).toEqual([]);
    off.unmount();

    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/settings/admin',
      routes: {
        'GET /ops/flags': flags(ALL_ON),
        'GET /ai/connections': () => json(200, []),
        'GET /ai/budgets': () => json(200, { month_start: at, budgets: [] }),
      },
    });
    await screen.findByText('You can manage this workspace.');
    const group = within(screen.getByRole('navigation', { name: 'Admin' }));
    expect(group.getByRole('heading', { name: 'AI' })).toBeInTheDocument();
    await user.click(group.getByRole('link', { name: 'AI providers and budgets' }));
    expect(
      await screen.findByRole('heading', { name: 'AI providers and budgets', level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText(/No connections yet/)).toBeInTheDocument();
    expect(await screen.findByText(/No budgets yet/)).toBeInTheDocument();
    expect(window.location.hash).toBe('#/settings/admin/ai');
  });

  it('REQ-438: under graded the section stays off even with the gateway flag set', async () => {
    const { calls } = renderSignedIn({
      hash: '#/settings/admin/ai',
      routes: { 'GET /ops/flags': flags(ALL_ON, 'graded') },
    });
    expect(
      await screen.findByText(/AI providers and budgets are off for this deployment/),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Admin' })).queryByRole('heading', {
        name: 'AI',
      }),
    ).not.toBeInTheDocument();
    expect(aiCalls(calls)).toEqual([]);
  });

  it('REQ-438: each half names its flag when off and calls nothing for it', async () => {
    const { calls } = open({ 'GET /ops/flags': flags(['RELAY_AI_GATEWAY']) });
    expect(await screen.findByText(/Provider connections are off/)).toHaveTextContent(
      'RELAY_PROVIDER_CONNECTIONS',
    );
    expect(screen.getByText(/Budgets are off/)).toHaveTextContent('RELAY_AI_BUDGETS');
    expect(aiCalls(calls)).toEqual([]);
  });

  it('REQ-438: lists connections and adds one, sending the key once and keeping it nowhere', async () => {
    const user = userEvent.setup();
    let list = [connection];
    const added = { ...connection, id: '7f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e', provider: 'acme' };
    const { calls, queryClient } = open({
      'GET /ai/connections': () => json(200, list),
      'POST /ai/connections': () => {
        list = [...list, added];
        return json(200, added);
      },
    });
    const card = within(await screen.findByRole('article', { name: 'openai' }));
    expect(card.getByText('https://api.example.com/v1')).toBeInTheDocument();
    expect(card.getByText('gpt-a, gpt-b')).toBeInTheDocument();
    expect(card.getByText('Ends in wxyz')).toBeInTheDocument();
    expect(card.getByText('Off')).toBeInTheDocument();

    const form = within(screen.getByRole('form', { name: 'Add a connection' }));
    await user.type(form.getByLabelText('Provider'), 'acme');
    await user.type(form.getByLabelText('Base URL'), 'http://api.acme.test/v1');
    await user.type(form.getByLabelText('Models, one per line'), 'model-one{Enter}model-two');
    const key = form.getByLabelText('API key');
    await user.type(key, 'sk-test-0123456789');
    await user.click(form.getByRole('button', { name: 'Add connection' }));
    // A refused field clears the key too: it is typed again for each try.
    expect(form.getByLabelText('Base URL')).toHaveAccessibleDescription(/Enter an https address/);
    expect(form.getByLabelText('Base URL')).toHaveAttribute('aria-invalid', 'true');
    expect(form.getByLabelText('Base URL')).toHaveFocus();
    expect(form.getByRole('status')).toHaveTextContent(
      /^Enter an https address.*Enter the key again to retry\.$/,
    );
    expect(key).toHaveValue('');
    expect(calls.some(({ method }) => method === 'POST')).toBe(false);

    await user.clear(form.getByLabelText('Base URL'));
    await user.type(form.getByLabelText('Base URL'), 'https://api.acme.test/v1');
    await user.type(key, 'sk-test-0123456789');
    await user.click(form.getByRole('button', { name: 'Add connection' }));
    expect(await form.findByRole('status')).toHaveTextContent(
      'Added acme. It starts off: test it, then turn it on.',
    );
    const post = calls.find(({ method }) => method === 'POST');
    expect(JSON.parse(post?.body ?? '{}')).toEqual({
      provider: 'acme',
      baseUrl: 'https://api.acme.test/v1',
      models: ['model-one', 'model-two'],
      apiKey: 'sk-test-0123456789',
    });
    expect(post?.headers.get('authorization')).toBeNull();
    expect(key).toHaveValue('');
    expect(form.getByLabelText('Provider')).toHaveValue('');
    expect(await screen.findByRole('article', { name: 'acme' })).toBeInTheDocument();
    expect(JSON.stringify(queryClient.getMutationCache().getAll())).not.toContain('sk-test');
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state),
      ),
    ).not.toContain('sk-test');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-438: shows the api refusal of a new connection and asks for the key again', async () => {
    const user = userEvent.setup();
    open({
      'POST /ai/connections': () =>
        apiError(400, 'invalid_request', 'That base URL is not on the allowlist'),
    });
    const form = within(await screen.findByRole('form', { name: 'Add a connection' }));
    await user.type(form.getByLabelText('Provider'), 'acme');
    await user.type(form.getByLabelText('Base URL'), 'https://api.acme.test/v1');
    await user.type(form.getByLabelText('Models, one per line'), 'model-one');
    await user.type(form.getByLabelText('API key'), 'sk-test-0123456789');
    await user.click(form.getByRole('button', { name: 'Add connection' }));
    expect(await form.findByRole('status')).toHaveTextContent(
      'Could not add the connection. That base URL is not on the allowlist Enter the key again to retry.',
    );
    expect(form.getByLabelText('API key')).toHaveValue('');
    expect(form.getByLabelText('Provider')).toHaveValue('acme');
  });

  it('REQ-438: tests a connection and turns it on, with a refusal shown beside that connection', async () => {
    const user = userEvent.setup();
    let toggles = 0;
    let tests = 0;
    let current = connection;
    const other = { ...connection, id: '8f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e', provider: 'acme' };
    const { calls } = open({
      'GET /ai/connections': () => json(200, [current, other]),
      [`POST /ai/connections/${connection.id}/test`]: () => {
        tests += 1;
        if (tests === 1) return json(200, { ok: false });
        if (tests === 2)
          return apiError(502, 'provider_unreachable', 'The provider did not answer');
        return json(200, { ok: true });
      },
      [`PUT /ai/connections/${connection.id}/enabled`]: () => {
        toggles += 1;
        return toggles === 1
          ? apiError(409, 'conflict', 'Test the connection before turning it on')
          : json(200, (current = { ...connection, enabled: true }));
      },
    });
    const card = within(await screen.findByRole('article', { name: 'openai' }));
    await user.click(card.getByRole('button', { name: 'Test connection' }));
    expect(
      await card.findByText("The provider refused the stored key or didn't answer."),
    ).toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Test connection' }));
    expect(
      await card.findByText('Could not test the connection. The provider did not answer'),
    ).toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Test connection' }));
    expect(await card.findByText('The stored key worked.')).toBeInTheDocument();

    await user.click(card.getByRole('button', { name: 'Turn on' }));
    expect(await card.findByRole('alert')).toHaveTextContent(
      'Could not turn on the connection. Test the connection before turning it on',
    );
    const untouched = within(screen.getByRole('article', { name: 'acme' }));
    expect(untouched.queryByRole('alert')).not.toBeInTheDocument();
    expect(untouched.getByRole('button', { name: 'Turn on' })).toBeEnabled();
    await user.click(card.getByRole('button', { name: 'Turn on' }));
    expect(await card.findByRole('button', { name: 'Turn off' })).toBeInTheDocument();
    expect(card.getByText('On')).toBeInTheDocument();
    const put = calls.filter(({ method }) => method === 'PUT');
    expect(put.map(({ body }) => body)).toEqual(['{"enabled":true}', '{"enabled":true}']);
  });

  it('REQ-438: lists budgets with spend, sets one in exact micro-dollars and shows a nesting refusal', async () => {
    const user = userEvent.setup();
    let puts = 0;
    const { calls } = open({
      'PUT /ai/budgets': () => {
        puts += 1;
        return puts === 1
          ? apiError(
              422,
              'budget_not_nested',
              'workflow wf_a budget 200000000 is over the workspace budget 100000000',
            )
          : json(200, { before: null, after: '100000' });
      },
    });
    const budgetList = await screen.findByRole('region', { name: 'Budgets' });
    const names = (await within(budgetList).findAllByRole('article')).map(
      (article) => within(article).getByRole('heading').textContent,
    );
    expect(names).toEqual(['Workspace monthly budget', 'Cap on each run']);
    const workspace = within(screen.getByRole('article', { name: 'Workspace monthly budget' }));
    expect(workspace.getByText('$100.00')).toBeInTheDocument();
    expect(workspace.getByText('$12.345678')).toBeInTheDocument();
    const cap = within(screen.getByRole('article', { name: 'Cap on each run' }));
    expect(cap.getByText('$0.25')).toBeInTheDocument();
    expect(cap.queryByText('Spent this month')).not.toBeInTheDocument();
    // D-2489: one Budgets panel with a usage link, and a meter where spend is known.
    expect(within(budgetList).getByRole('link', { name: 'See usage' })).toHaveAttribute(
      'href',
      '#/ai/usage',
    );
    expect(workspace.getByRole('meter', { name: 'Workspace monthly budget spent' })).toHaveValue(
      12345678,
    );
    expect(cap.queryByRole('meter')).toBeNull();

    const form = within(screen.getByRole('form', { name: 'Set a budget' }));
    await user.selectOptions(form.getByLabelText('Applies to'), 'One workflow, per month');
    await user.type(form.getByLabelText('Amount in dollars'), '200');
    await user.click(form.getByRole('button', { name: 'Save budget' }));
    expect(form.getByLabelText('Workflow')).toHaveAccessibleDescription(
      'Enter the workflow this budget is for.',
    );
    await user.type(form.getByLabelText('Workflow'), 'wf_a');
    await user.click(form.getByRole('button', { name: 'Save budget' }));
    expect(await form.findByRole('status')).toHaveTextContent(
      'Could not save the budget. workflow wf_a budget 200000000 is over the workspace budget 100000000',
    );

    await user.selectOptions(form.getByLabelText('Applies to'), 'Each run');
    await user.clear(form.getByLabelText('Workflow (leave empty for every workflow)'));
    await user.clear(form.getByLabelText('Amount in dollars'));
    await user.type(form.getByLabelText('Amount in dollars'), '0.1');
    await user.click(form.getByRole('button', { name: 'Save budget' }));
    expect(await form.findByRole('status')).toHaveTextContent(
      'Saved. Cap on each run is now $0.10.',
    );
    const bodies = calls.filter(({ method }) => method === 'PUT').map(({ body }) => body);
    expect(bodies).toEqual([
      '{"scope":"workflow","workflow_id":"wf_a","limit_micros":"200000000"}',
      '{"scope":"run","limit_micros":"100000"}',
    ]);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-438: removes a budget only after confirming', async () => {
    const user = userEvent.setup();
    const workflowBudget = {
      scope: 'workflow',
      workflow_id: 'wf a/b',
      limit_micros: '5000000',
      spent_micros: '1',
      updated_at: at,
      updated_by: null,
    };
    const { calls } = open({
      'GET /ai/budgets': () =>
        json(200, { ...budgets, budgets: [...budgets.budgets, workflowBudget] }),
      'DELETE /ai/budgets?scope=run': () => json(200, { before: '250000', after: null }),
      'DELETE /ai/budgets?scope=workflow&workflowId=wf+a%2Fb': () =>
        json(200, { before: '5000000', after: null }),
    });
    const flow = within(await screen.findByRole('article', { name: 'Monthly budget for wf a/b' }));
    expect(flow.getByText('$5.00')).toBeInTheDocument();
    expect(flow.getByText('$0.000001')).toBeInTheDocument();
    await user.click(flow.getByRole('button', { name: 'Remove budget' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove budget' }),
    );
    const removed = await screen.findByText('Removed the monthly budget for wf a/b.');
    await waitFor(() => {
      expect(removed).toHaveFocus();
    });

    const cap = within(await screen.findByRole('article', { name: 'Cap on each run' }));
    await user.click(cap.getByRole('button', { name: 'Remove budget' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(calls.filter(({ method }) => method === 'DELETE')).toHaveLength(1);

    await user.click(cap.getByRole('button', { name: 'Remove budget' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove budget' }),
    );
    expect(await screen.findByText('Removed the cap on each run.')).toBeInTheDocument();
    await waitFor(() => {
      expect(calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path)).toEqual([
        '/ai/budgets?scope=workflow&workflowId=wf+a%2Fb',
        '/ai/budgets?scope=run',
      ]);
    });
  });

  it('REQ-438: a member who is not an admin reads budgets and never asks for connections', async () => {
    const { calls } = open({
      'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
    });
    expect(
      await screen.findByText('Only admins and owners manage provider connections.'),
    ).toBeInTheDocument();
    expect(await screen.findByRole('article', { name: 'Workspace monthly budget' })).toBeVisible();
    expect(screen.getByText('Only admins and owners change budgets.')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Set a budget' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove budget' })).not.toBeInTheDocument();
    expect(calls.some(({ path }) => path === '/ai/connections')).toBe(false);
  });

  it("REQ-421: each connection card shows the gateway's view of it, and a failed health read leaves the card working", async () => {
    const other = { ...connection, id: '8f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e', provider: 'acme' };
    const quiet = { ...connection, id: '9f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e', provider: 'quiet' };
    const window = { calls: 0, failures: 0, errorRate: null, p50Ms: null, p95Ms: null };
    const { calls } = open({
      'GET /ai/connections': () => json(200, [connection, other, quiet]),
      'GET /ai/connections/health': () =>
        json(200, {
          breaker: true,
          windowMs: 300_000,
          connections: [
            {
              connectionId: connection.id,
              state: 'open',
              consecutiveFailures: 5,
              retryInMs: 12_400,
              window: { calls: 5, failures: 5, errorRate: 1, p50Ms: 900, p95Ms: 950 },
            },
            {
              connectionId: other.id,
              state: 'closed',
              consecutiveFailures: 0,
              retryInMs: null,
              window: {
                ...window,
                calls: 40,
                failures: 2,
                errorRate: 0.05,
                p50Ms: 300,
                p95Ms: 1200,
              },
            },
          ],
        }),
    });
    const card = within(await screen.findByRole('article', { name: 'openai' }));
    expect(
      await card.findByText('Skipped for 13 seconds after 5 failures in a row'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('article', { name: 'acme' })).getByText(
        '40 calls, 2 failed (5%), p95 1200 ms',
      ),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('article', { name: 'quiet' })).getByText(
        'No calls since the gateway started',
      ),
    ).toBeInTheDocument();
    // One read serves every card.
    expect(calls.filter(({ path }) => path === '/ai/connections/health')).toHaveLength(1);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-421: a failed health read says so on the card and nothing else breaks', async () => {
    const user = userEvent.setup();
    open({
      'GET /ai/connections/health': () => apiError(500, 'internal_error', 'Internal error'),
      [`POST /ai/connections/${connection.id}/test`]: () => json(200, { ok: true }),
    });
    const card = within(await screen.findByRole('article', { name: 'openai' }));
    expect(await card.findByText('Health unavailable')).toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Test connection' }));
    expect(await card.findByText('The stored key worked.')).toBeInTheDocument();
  });

  it('REQ-420: each connection card shows where its provider keeps data, as the operator marked it', async () => {
    const eu = {
      ...connection,
      dataControls: { region: 'eu', zeroRetention: true, dataCollection: null },
    };
    const router = {
      ...connection,
      id: '8f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e',
      provider: 'router',
      dataControls: { region: null, zeroRetention: false, dataCollection: 'deny' },
    };
    const older = { ...connection, id: '9f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e', provider: 'older' };
    open({ 'GET /ai/connections': () => json(200, [eu, router, older]) });
    const card = (name: string) => within(screen.getByRole('article', { name }));
    await screen.findByRole('article', { name: 'openai' });
    expect(card('openai').getByText('EU region, no data retention')).toBeInTheDocument();
    expect(
      card('router').getByText('Region not stated, may keep data, no data collection'),
    ).toBeInTheDocument();
    expect(card('older').getByText('Not reported by the gateway')).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
