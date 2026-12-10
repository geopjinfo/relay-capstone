// @vitest-environment jsdom
import '../support/dom.js';
import type { FlagName } from '@relay/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const ON: FlagName[] = ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS', 'RELAY_GATEWAY_KEYS'];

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
const active = {
  id: 'ext_6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e',
  label: 'Billing app',
  routes: ['openai/gpt-a'],
  rpm_limit: 60,
  monthly_budget_micros: '5000000',
  spent_this_month_micros: '1250000',
  created_at: at,
  revoked_at: null,
};
const revoked = {
  ...active,
  id: 'ext_7f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e',
  label: 'Old app',
  revoked_at: '2026-12-02T00:00:00.000Z',
};
const KEY = `prism_${'A1b2_C3d-'.repeat(4)}abcdefg`;

function open(routes: Record<string, Responder>, on: readonly FlagName[] = ON) {
  return renderSignedIn({
    hash: '#/settings/admin/ai',
    routes: {
      'GET /ops/flags': flags(on),
      'GET /ai/connections': () => json(200, []),
      'GET /ai/routes': () => json(200, []),
      'GET /ai/gateway-keys': () => json(200, { keys: [active, revoked] }),
      ...routes,
    },
  });
}

const keyCalls = (calls: Recorded[]) =>
  calls.filter(({ path }) => path.startsWith('/ai/gateway-keys'));

const REVOKE = '/ai/gateway-keys/ext_6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e/revoke';

async function mintOne(user: ReturnType<typeof userEvent.setup>) {
  const form = within(await screen.findByRole('form', { name: 'Mint a gateway key' }));
  await user.type(form.getByLabelText('Label'), 'CRM');
  await user.type(form.getByLabelText('Routes, one per line'), 'openai/gpt-a');
  await user.type(form.getByLabelText('Monthly budget (dollars)'), '1');
  await user.click(form.getByRole('button', { name: 'Mint key' }));
  return screen.findByRole('region', { name: 'Gateway key minted' });
}

const mintAnswer = () =>
  json(201, { ...active, id: 'ext_8f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e', label: 'CRM', key: KEY });

async function revokeBilling(user: ReturnType<typeof userEvent.setup>) {
  const card = within(await screen.findByRole('article', { name: 'Billing app' }));
  const button = card.getByRole('button', { name: 'Revoke Billing app' });
  await user.click(button);
  await user.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke' }),
  );
  return button;
}

describe('REQ-423: gateway keys in Admin > AI', () => {
  it('REQ-423: names its flag when off and calls nothing for it', async () => {
    const { calls } = open({}, ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS']);
    expect(await screen.findByText(/Gateway keys are off/)).toHaveTextContent('RELAY_GATEWAY_KEYS');
    expect(keyCalls(calls)).toEqual([]);
  });

  it('REQ-423: lists keys with routes, limits and spend, and marks revoked ones', async () => {
    open({});
    const card = within(await screen.findByRole('article', { name: 'Billing app' }));
    expect(card.getByText('openai/gpt-a')).toBeInTheDocument();
    expect(card.getByText('60 per minute')).toBeInTheDocument();
    expect(card.getByText('$1.25 of $5.00')).toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Revoke Billing app' })).toBeEnabled();
    const old = within(screen.getByRole('article', { name: 'Old app' }));
    expect(old.getByText('Revoked')).toBeInTheDocument();
    expect(old.queryByRole('button', { name: /Revoke/ })).not.toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-423: mints a key, shows it once with a copy button, and keeps it out of the query cache', async () => {
    const user = userEvent.setup();
    let list = [active];
    const minted = { ...active, id: 'ext_8f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e', label: 'CRM' };
    const { calls, queryClient } = open({
      'GET /ai/gateway-keys': () => json(200, { keys: list }),
      'POST /ai/gateway-keys': () => {
        list = [minted, ...list];
        return json(201, { ...minted, key: KEY });
      },
    });
    const form = within(await screen.findByRole('form', { name: 'Mint a gateway key' }));
    await user.click(form.getByRole('button', { name: 'Mint key' }));
    expect(form.getByRole('status')).toHaveTextContent(/Enter a label/);
    expect(calls.some(({ method }) => method === 'POST')).toBe(false);

    await user.type(form.getByLabelText('Label'), '  CRM ');
    await user.type(form.getByLabelText('Routes, one per line'), 'openai/gpt-a{Enter}openai/gpt-b');
    await user.clear(form.getByLabelText('Requests per minute'));
    await user.type(form.getByLabelText('Requests per minute'), '120');
    await user.type(form.getByLabelText('Monthly budget (dollars)'), '2.50');
    await user.click(form.getByRole('button', { name: 'Mint key' }));

    const shown = await screen.findByRole('region', { name: 'Gateway key minted' });
    expect(within(shown).getByText(KEY)).toBeInTheDocument();
    expect(within(shown).getByRole('button', { name: 'Copy gateway key' })).toBeInTheDocument();
    expect(within(shown).getByText(/only see it here once/)).toBeInTheDocument();
    const post = calls.find(({ method }) => method === 'POST');
    expect(post?.path).toBe('/ai/gateway-keys');
    expect(post?.headers.get('authorization')).toBeNull();
    expect(JSON.parse(post?.body ?? '{}')).toEqual({
      label: 'CRM',
      routes: ['openai/gpt-a', 'openai/gpt-b'],
      rpm_limit: 120,
      monthly_budget_micros: '2500000',
    });
    expect(await screen.findByRole('article', { name: 'CRM' })).toBeInTheDocument();
    const cached = JSON.stringify([
      queryClient.getMutationCache().getAll(),
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
    ]);
    expect(cached).not.toContain('prism_');
    expect(await axeViolations(document.body)).toEqual([]);

    await user.click(within(shown).getByRole('button', { name: 'Done' }));
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Mint a gateway key' })).toBeInTheDocument();
  });

  it('REQ-423: shows the api refusal of a mint beside the form', async () => {
    const user = userEvent.setup();
    open({
      'POST /ai/gateway-keys': () =>
        apiError(409, 'key_limit_reached', 'This workspace has 20 active gateway keys'),
    });
    const form = within(await screen.findByRole('form', { name: 'Mint a gateway key' }));
    await user.type(form.getByLabelText('Label'), 'CRM');
    await user.type(form.getByLabelText('Routes, one per line'), 'openai/gpt-a');
    await user.type(form.getByLabelText('Monthly budget (dollars)'), '1');
    await user.click(form.getByRole('button', { name: 'Mint key' }));
    expect(await form.findByText(/20 active gateway keys/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Gateway key minted' })).not.toBeInTheDocument();
  });

  it('REQ-423: revokes a key only after confirming', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      'POST /ai/gateway-keys/ext_6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e/revoke': () =>
        json(200, { ...active, revoked_at: at }),
    });
    const card = within(await screen.findByRole('article', { name: 'Billing app' }));
    await user.click(card.getByRole('button', { name: 'Revoke Billing app' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    );
    expect(calls.filter(({ method }) => method === 'POST')).toEqual([]);

    await user.click(card.getByRole('button', { name: 'Revoke Billing app' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke' }),
    );
    expect(await screen.findByText('Revoked Billing app.')).toBeInTheDocument();
    await waitFor(() => {
      expect(calls.filter(({ method }) => method === 'POST').map(({ path }) => path)).toEqual([
        '/ai/gateway-keys/ext_6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e/revoke',
      ]);
    });
  });

  it('REQ-423: a member who is not an admin never asks for gateway keys', async () => {
    const { calls } = open({
      'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
    });
    expect(
      await screen.findByText('Only admins and owners manage gateway keys.'),
    ).toBeInTheDocument();
    expect(keyCalls(calls)).toEqual([]);
  });

  it('REQ-423: a key that is already gone refreshes the list and says so', async () => {
    const user = userEvent.setup();
    const { calls } = open({
      [`POST ${REVOKE}`]: () => apiError(404, 'not_found', 'Gateway key not found'),
    });
    await revokeBilling(user);
    const status = await screen.findByText('Billing app no longer exists.');
    await waitFor(() => {
      expect(
        calls.filter(({ method, path }) => method === 'GET' && path === '/ai/gateway-keys'),
      ).toHaveLength(2);
    });
    await waitFor(() => {
      expect(status).toHaveFocus();
    });
  });

  it('REQ-423: a failed revoke says so and returns focus to its Revoke button', async () => {
    const user = userEvent.setup();
    open({ [`POST ${REVOKE}`]: () => apiError(500, 'internal', 'Internal error') });
    const button = await revokeBilling(user);
    expect(await screen.findByText(/Could not revoke Billing app\./)).toBeInTheDocument();
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
    expect(button).toBeEnabled();
  });

  it('REQ-423: a failed revoke returns focus even when the next frame beats the re-render', async () => {
    // A loaded machine can paint before React commits the render that re-enables the button;
    // a frame callback run at once stands in for that (issue #996).
    const frame = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(performance.now());
        return 0;
      });
    try {
      const user = userEvent.setup();
      open({ [`POST ${REVOKE}`]: () => apiError(500, 'internal', 'Internal error') });
      const button = await revokeBilling(user);
      expect(await screen.findByText(/Could not revoke Billing app\./)).toBeInTheDocument();
      await waitFor(() => {
        expect(button).toHaveFocus();
      });
    } finally {
      frame.mockRestore();
    }
  });

  it('REQ-423: Done moves focus to the mint form', async () => {
    const user = userEvent.setup();
    open({ 'POST /ai/gateway-keys': mintAnswer });
    const shown = await mintOne(user);
    await user.click(within(shown).getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('heading', { name: 'Mint a gateway key' })).toHaveFocus();
  });

  it('REQ-423: the minted key stays out of storage and the address, asks before leaving, and is gone after leaving', async () => {
    const user = userEvent.setup();
    open({ 'POST /ai/gateway-keys': mintAnswer });
    const shown = await mintOne(user);
    expect(within(shown).getByText(KEY)).toBeInTheDocument();
    const stored = (store: Storage) =>
      Array.from(
        { length: store.length },
        (_, i) => store.getItem(store.key(i) ?? '') ?? '',
      ).join();
    expect(stored(window.localStorage)).not.toContain('prism_');
    expect(stored(window.sessionStorage)).not.toContain('prism_');
    expect(window.location.href).not.toContain('prism_');
    const reload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(reload()).toBe(false);

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await user.click(screen.getByRole('link', { name: 'Workflows' }));
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('gateway key'));
      expect(window.location.hash).toBe('#/settings/admin/ai');
      expect(screen.getByText(KEY)).toBeInTheDocument();

      confirm.mockReturnValue(true);
      await user.click(screen.getByRole('link', { name: 'Workflows' }));
      await waitFor(() => {
        expect(screen.queryByText(KEY)).not.toBeInTheDocument();
      });
      expect(reload()).toBe(true);
      window.location.hash = '#/settings/admin/ai';
      expect(await screen.findByRole('form', { name: 'Mint a gateway key' })).toBeInTheDocument();
      expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    } finally {
      confirm.mockRestore();
    }
  });

  it('REQ-423: calls nothing for gateway keys with provider connections off', async () => {
    const { calls } = open({}, ['RELAY_AI_GATEWAY', 'RELAY_GATEWAY_KEYS']);
    expect(await screen.findByText(/Gateway keys are off/)).toBeInTheDocument();
    expect(keyCalls(calls)).toEqual([]);
  });

  it('REQ-423: a token tab never asks for gateway keys', async () => {
    const { calls } = renderConsole({ hash: '#/settings/admin/ai' });
    expect(await screen.findByText('Settings need a signed-in session.')).toBeInTheDocument();
    expect(keyCalls(calls)).toEqual([]);
  });
});
