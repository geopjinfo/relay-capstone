// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ExampleList, WorkflowSummary } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const FLAG = {
  name: 'RELAY_EXAMPLES',
  value: true,
  source: 'env',
  graded: 'forced_off',
  description: 'Example workflows',
};
const flagsOn = () => json(200, { profile: 'production', flags: [FLAG] });

function summary(id: string, name: string): WorkflowSummary {
  return {
    id,
    name,
    description: null,
    status: 'draft',
    trigger_type: 'webhook',
    created_at: '2026-12-08T10:00:00.000Z',
    updated_at: '2026-12-08T10:00:00.000Z',
    published_at: null,
  };
}

const REFUND = summary('example_wf_refund_once', 'Refund with no double charge');
const TRIAGE = summary('example_wf_triage_guarded', 'Support triage with injection defence');
const MINE = summary('wf_mine', 'My workflow');

function example(workflowId: string, templateId: string, name: string) {
  return {
    workflow_id: workflowId,
    template_id: templateId,
    name,
    status: 'draft' as const,
    loaded_at: '2026-12-08T10:00:00.000Z',
  };
}

/** A workspace that holds `mine` and gains the examples when they are loaded. */
function world(opts: { loaded?: boolean } = {}) {
  let loaded = opts.loaded === true;
  const examples = (): ExampleList => ({
    examples: loaded
      ? [
          example(REFUND.id, 'wf_refund_once', REFUND.name),
          example(TRIAGE.id, 'wf_triage_guarded', TRIAGE.name),
        ]
      : [],
  });
  const routes: Record<string, Responder> = {
    'GET /ops/flags': flagsOn,
    'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: 'editor' }),
    'GET /workflows?limit=50': () =>
      json(200, { workflows: loaded ? [TRIAGE, REFUND, MINE] : [MINE], next_cursor: null }),
    'GET /examples': () => json(200, examples()),
    'POST /examples': () => {
      loaded = true;
      return json(200, {
        loaded: [
          {
            workflow_id: REFUND.id,
            template_id: 'wf_refund_once',
            webhook_secret: 's3cr3t-refund',
          },
          { workflow_id: TRIAGE.id, template_id: 'wf_triage_guarded', webhook_secret: null },
        ],
        skipped: [],
        unavailable: ['wf_incident_rollback'],
      });
    },
    'DELETE /examples': () => {
      loaded = false;
      return json(200, {
        removed: [REFUND.id],
        kept: [{ workflow_id: TRIAGE.id, reason: 'has_runs' }],
      });
    },
  };
  return routes;
}

const exampleCalls = (calls: Recorded[]) =>
  calls.filter((c) => c.path === '/examples').map((c) => c.method);
const table = () => screen.getByRole('table');

describe('example workflows in the console (REQ-346)', () => {
  it('REQ-346: Load examples adds them, says what loaded, shows a webhook secret once and tags the rows', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({ hash: '#/workflows', routes: world() });
    await pageHeading('Workflows');
    await user.click(await screen.findByRole('button', { name: 'Load examples' }));
    const result = await screen.findByRole('region', { name: 'Examples loaded' });
    expect(result).toHaveTextContent(
      'Loaded 2 examples: Refund with no double charge, Support triage with injection defence.',
    );
    expect(result).toHaveTextContent('Not available on this deployment: wf_incident_rollback.');
    expect(result).toHaveTextContent(
      'Webhook secret for Refund with no double charge, shown only now: s3cr3t-refund',
    );
    expect(
      within(result).getByRole('button', {
        name: 'Copy webhook secret for Refund with no double charge',
      }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(within(table()).getAllByText('Example')).toHaveLength(2);
    });
    const mine = within(table()).getByRole('link', { name: 'My workflow' }).closest('tr');
    expect(mine).not.toHaveTextContent('Example');
    expect(exampleCalls(calls)).toContain('POST');
  });

  it('REQ-346: loading again when every example is there says so', async () => {
    const user = userEvent.setup();
    const routes = world({ loaded: true });
    routes['POST /examples'] = () =>
      json(200, {
        loaded: [],
        skipped: ['wf_refund_once', 'wf_triage_guarded'],
        unavailable: [],
      });
    renderSignedIn({ hash: '#/workflows', routes });
    await pageHeading('Workflows');
    await user.click(await screen.findByRole('button', { name: 'Load examples' }));
    const result = await screen.findByRole('region', { name: 'Examples loaded' });
    expect(result).toHaveTextContent('No new examples.');
    expect(result).toHaveTextContent(
      'Already loaded: Refund with no double charge, Support triage with injection defence.',
    );
  });

  it('REQ-346: Remove untouched examples asks first, then names what it removed and why it kept the rest', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({ hash: '#/workflows', routes: world({ loaded: true }) });
    await pageHeading('Workflows');
    await user.click(await screen.findByRole('button', { name: 'Remove untouched examples' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove untouched examples?' });
    expect(exampleCalls(calls)).not.toContain('DELETE');
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    const result = await screen.findByRole('region', { name: 'Examples removed' });
    expect(result).toHaveTextContent('Removed 1 example: Refund with no double charge.');
    expect(result).toHaveTextContent('Kept Support triage with injection defence: it has runs.');
    // The Remove button can be gone now, so the summary takes focus.
    expect(result.parentElement).toHaveFocus();
    expect(exampleCalls(calls)).toContain('DELETE');
  });

  it.each(['viewer', 'approver'] as const)(
    'REQ-346: a %s sees the Example tags but no load or remove buttons',
    async (role) => {
      renderSignedIn({
        hash: '#/workflows',
        routes: {
          ...world({ loaded: true }),
          'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: role }),
        },
      });
      await pageHeading('Workflows');
      await waitFor(() => {
        expect(within(table()).getAllByText('Example')).toHaveLength(2);
      });
      expect(screen.queryByRole('button', { name: 'Load examples' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Remove untouched examples' })).toBeNull();
    },
  );

  it('REQ-346: a refused load shows the api error and loads nothing', async () => {
    const user = userEvent.setup();
    const routes = world();
    routes['POST /examples'] = () =>
      apiError(409, 'conflict', 'Another load of the examples is still running');
    renderSignedIn({ hash: '#/workflows', routes });
    await pageHeading('Workflows');
    await user.click(await screen.findByRole('button', { name: 'Load examples' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Another load of the examples is still running',
    );
    expect(screen.queryByRole('region', { name: 'Examples loaded' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Load examples' })).toBeEnabled();
  });

  it('REQ-346: the webhook secret is not kept in the query client once the load settles', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn({ hash: '#/workflows', routes: world() });
    await pageHeading('Workflows');
    await user.click(await screen.findByRole('button', { name: 'Load examples' }));
    await screen.findByRole('region', { name: 'Examples loaded' });
    await waitFor(() => {
      expect(
        JSON.stringify(
          queryClient
            .getMutationCache()
            .getAll()
            .map((m) => m.state.data),
        ),
      ).not.toContain('s3cr3t');
    });
  });

  it('REQ-346: a session with no workspace role sees the Example tags but no load or remove buttons', async () => {
    const { calls } = renderSignedIn({
      hash: '#/workflows',
      routes: { ...world({ loaded: true }), 'GET /auth/session': () => json(200, TEST_SESSION) },
    });
    await pageHeading('Workflows');
    await waitFor(() => {
      expect(within(table()).getAllByText('Example')).toHaveLength(2);
    });
    expect(screen.queryByRole('button', { name: 'Load examples' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove untouched examples' })).toBeNull();
    expect(exampleCalls(calls)).toEqual(['GET']);
  });

  it('REQ-346: without the flag, or on a token tab, the page asks nothing about examples', async () => {
    const routes = world({ loaded: true });
    const off = renderSignedIn({
      hash: '#/workflows',
      routes: {
        ...routes,
        'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
      },
    });
    await pageHeading('Workflows');
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: 'Load examples' })).toBeNull();
    expect(exampleCalls(off.calls)).toEqual([]);
    off.unmount();

    const token = renderConsole({ hash: '#/workflows', routes });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() => {
      expect(token.calls.some((c) => c.path.startsWith('/workflows'))).toBe(true);
    });
    expect(screen.queryByRole('button', { name: 'Load examples' })).toBeNull();
    expect(exampleCalls(token.calls)).toEqual([]);
  });

  it('REQ-346: the examples controls and results have no axe violations', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/workflows', routes: world() });
    await pageHeading('Workflows');
    await user.click(await screen.findByRole('button', { name: 'Load examples' }));
    await screen.findByRole('region', { name: 'Examples loaded' });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
