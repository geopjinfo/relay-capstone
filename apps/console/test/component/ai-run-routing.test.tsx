// @vitest-environment jsdom
import '../support/dom.js';
import { AiDefaultRouteWrite, type FlagName } from '@relay/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const ON: FlagName[] = ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS', 'RELAY_SECRETS'];

function flags(on: readonly FlagName[]) {
  return () =>
    json(200, {
      profile: 'production',
      flags: on.map((name) => ({
        name,
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: name,
      })),
    });
}

const at = '2026-12-01T00:00:00.000Z';
const route = (alias: string, retired = false) => ({
  alias,
  version: 1,
  steps: [],
  retired,
  createdAt: at,
});
const key = (generation: number) => ({ keyId: 'run:ws_default', generation, mintedAt: at });

function open(routes: Record<string, Responder>) {
  return renderSignedIn({
    hash: '#/settings/admin/ai',
    routes: {
      'GET /ops/flags': flags(ON),
      'GET /ai/connections': () => json(200, []),
      'GET /ai/routes': () => json(200, [route('fast'), route('smart'), route('old', true)]),
      'GET /ai/run-key': () => apiError(404, 'not_found', 'This workspace has no run key yet'),
      'GET /ai/default-route': () => json(200, { route: null, version: 0 }),
      ...routes,
    },
  });
}

const writes = (calls: Recorded[], path: string) =>
  calls
    .filter((c) => c.path === path && (c.method === 'POST' || c.method === 'PUT'))
    .map(({ method, body }) => {
      const parsed: unknown = JSON.parse(body ?? 'null');
      return { method, body: parsed };
    });

const section = async () => within(await screen.findByRole('region', { name: 'Routes for runs' }));

describe('REQ-416: routes for runs in Admin > AI', () => {
  it('REQ-416: with no run key an admin mints one, and replacing it asks first', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'POST /ai/run-key': () => json(200, key(calls.filter((c) => c.method === 'POST').length)),
    });
    const runs = await section();
    expect(
      await runs.findByText(
        'No run key yet. AI steps that name a route fail until an admin mints one.',
      ),
    ).toBeInTheDocument();
    await user.click(runs.getByRole('button', { name: 'Mint run key' }));
    expect(await runs.findByText('Run key minted, generation 1.')).toBeInTheDocument();
    expect(runs.getByText('run:ws_default')).toBeInTheDocument();

    await user.click(runs.getByRole('button', { name: 'Replace run key' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('Replace the run key?')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(writes(calls, '/ai/run-key')).toHaveLength(1);
    await user.click(runs.getByRole('button', { name: 'Replace run key' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Replace run key',
      }),
    );
    expect(await runs.findByText('Run key minted, generation 2.')).toBeInTheDocument();
    expect(writes(calls, '/ai/run-key')).toHaveLength(2);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-416: an admin picks a live default route, sending the version it read, and can clear it', async () => {
    const user = userEvent.setup();
    let stored: { route: string | null; version: number } = { route: null, version: 0 };
    const { calls } = open({
      'GET /ai/run-key': () => json(200, key(1)),
      'GET /ai/default-route': () => json(200, stored),
      'PUT /ai/default-route': (req) => {
        const body = AiDefaultRouteWrite.parse(JSON.parse(req.body ?? 'null'));
        stored = { route: body.route, version: stored.version + 1 };
        return json(200, stored);
      },
    });
    const runs = await section();
    const select = await runs.findByRole('combobox', { name: 'Route' });
    // Retired routes are never offered.
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['No default', 'fast', 'smart']);
    const save = runs.getByRole('button', { name: 'Save default route' });
    expect(save).toBeDisabled();
    await user.selectOptions(select, 'smart');
    await user.click(save);
    expect(await runs.findByText('Saved. New AI steps start on smart.')).toBeInTheDocument();
    await user.selectOptions(select, 'No default');
    await user.click(runs.getByRole('button', { name: 'Save default route' }));
    expect(await runs.findByText('Saved. New AI steps start with no route.')).toBeInTheDocument();
    expect(writes(calls, '/ai/default-route')).toEqual([
      { method: 'PUT', body: { route: 'smart', version: 0 } },
      { method: 'PUT', body: { route: null, version: 1 } },
    ]);
  });

  it('REQ-416: the route select waits for the route list instead of offering only No default', async () => {
    let release = (): void => undefined;
    const listed = new Promise<void>((resolve) => {
      release = resolve;
    });
    open({
      'GET /ai/routes': async () => {
        await listed;
        return json(200, [route('fast'), route('smart'), route('old', true)]);
      },
    });
    const runs = await section();
    const card = within(await runs.findByRole('form', { name: 'Default route for new AI steps' }));
    expect(card.queryByRole('combobox', { name: 'Route' })).not.toBeInTheDocument();
    expect(card.queryByRole('button', { name: 'Save default route' })).not.toBeInTheDocument();
    release();
    const select = await card.findByRole('combobox', { name: 'Route' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['No default', 'fast', 'smart']);
  });

  it('REQ-416: a stale version shows the refusal and reloads the default route', async () => {
    const user = userEvent.setup();
    let reads = 0;
    let puts = 0;
    const { calls } = open({
      'GET /ai/default-route': () => {
        reads += 1;
        return json(200, reads === 1 ? { route: null, version: 0 } : { route: 'fast', version: 1 });
      },
      'PUT /ai/default-route': () => {
        puts += 1;
        return puts === 1
          ? apiError(
              409,
              'revision_conflict',
              'The default route changed. Read it again and retry.',
            )
          : json(200, { route: 'smart', version: 2 });
      },
    });
    const runs = await section();
    await user.selectOptions(await runs.findByRole('combobox', { name: 'Route' }), 'smart');
    await user.click(runs.getByRole('button', { name: 'Save default route' }));
    expect(
      await runs.findByText(
        'Could not save the default route. The default route changed. Read it again and retry.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(reads).toBe(2);
    });
    await user.click(runs.getByRole('button', { name: 'Save default route' }));
    expect(await runs.findByText('Saved. New AI steps start on smart.')).toBeInTheDocument();
    expect(writes(calls, '/ai/default-route').map((w) => w.body)).toEqual([
      { route: 'smart', version: 0 },
      { route: 'smart', version: 1 },
    ]);
  });

  it('REQ-416: a mint another admin got to first reloads the key, so the next click asks before replacing', async () => {
    const user = userEvent.setup();
    let minted = false;
    const { calls } = open({
      'GET /ai/run-key': () =>
        minted
          ? json(200, key(1))
          : apiError(404, 'not_found', 'This workspace has no run key yet'),
      'POST /ai/run-key': () => {
        minted = true;
        return apiError(409, 'run_key_taken', 'Another admin minted a run key. Reload and retry.');
      },
    });
    const runs = await section();
    await user.click(await runs.findByRole('button', { name: 'Mint run key' }));
    expect(
      await runs.findByText(
        'Could not mint the run key. Another admin minted a run key. Reload and retry.',
      ),
    ).toBeInTheDocument();
    await user.click(await runs.findByRole('button', { name: 'Replace run key' }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(writes(calls, '/ai/run-key')).toHaveLength(1);
  });

  it('REQ-416: when the route list fails the default route card says so instead of an empty select', async () => {
    const { calls } = open({
      // A 503 is retried twice before the card gives up (REQ-036). Retry-After: 0 keeps those
      // retries immediate; the default 1 s then 2 s backoff ends right on the 3 s findBy limit (#1030).
      'GET /ai/routes': () =>
        apiError(503, 'gateway_unavailable', 'The AI gateway is unavailable', {
          'retry-after': '0',
        }),
      'GET /ai/default-route': () => json(200, { route: 'fast', version: 2 }),
    });
    const runs = await section();
    const card = within(await runs.findByRole('form', { name: 'Default route for new AI steps' }));
    expect(await card.findByRole('alert')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/ai/routes')).toHaveLength(3);
    expect(card.queryByRole('combobox')).not.toBeInTheDocument();
    expect(card.queryByRole('button', { name: 'Save default route' })).not.toBeInTheDocument();
    expect(card.getByText('fast')).toBeInTheDocument();
  });

  it('REQ-416: a retired default shows a warning and stays selectable until changed', async () => {
    open({ 'GET /ai/default-route': () => json(200, { route: 'old', version: 3 }) });
    const runs = await section();
    expect(
      await runs.findByText('old is retired: AI steps that call it fail. Pick another route.'),
    ).toBeInTheDocument();
    const select = runs.getByRole('combobox', { name: 'Route' });
    expect(select).toHaveValue('old');
    expect(within(select).getByRole('option', { name: 'old (retired)' })).toBeInTheDocument();
  });

  it('REQ-416: a member sees the run key and default route without controls', async () => {
    const { calls } = open({
      'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
      'GET /ai/run-key': () => json(200, key(4)),
      'GET /ai/default-route': () => json(200, { route: 'fast', version: 2 }),
    });
    const runs = await section();
    expect(await runs.findByText('run:ws_default')).toBeInTheDocument();
    expect(await runs.findByText('fast')).toBeInTheDocument();
    expect(runs.queryByRole('button', { name: /run key/ })).not.toBeInTheDocument();
    expect(runs.queryByRole('combobox')).not.toBeInTheDocument();
    expect(runs.queryByRole('button', { name: 'Save default route' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  it('REQ-416: without the secrets store the run key is explained and never asked for', async () => {
    const { calls } = open({
      'GET /ops/flags': flags(['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS']),
    });
    const runs = await section();
    expect(await runs.findByText(/needs the secrets store/)).toHaveTextContent('RELAY_SECRETS');
    expect(await runs.findByRole('combobox', { name: 'Route' })).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/ai/run-key')).toBe(false);
  });

  it('REQ-416: with provider connections off the section is not shown and nothing is called', async () => {
    const { calls } = open({ 'GET /ops/flags': flags(['RELAY_AI_GATEWAY', 'RELAY_SECRETS']) });
    await screen.findByText(/Routes use provider connections, which are off/);
    expect(screen.queryByRole('region', { name: 'Routes for runs' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.path === '/ai/run-key' || c.path === '/ai/default-route')).toBe(
      false,
    );
  });
});
