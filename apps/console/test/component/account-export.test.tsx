// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Account, AccountExport } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const AT = '2026-12-01T10:00:00.000Z';
const ACCOUNT: Account = {
  id: 'usr_1',
  email: 'ops@example.com',
  display_name: 'Ops',
  email_verified: true,
  has_password: true,
  totp_enabled: false,
  totp_required: false,
  identities: [],
  sole_owner_of: [],
  created_at: AT,
};
const OLD: AccountExport = {
  id: 'exp_1',
  created_at: AT,
  expires_at: '2026-12-08T10:00:00.000Z',
  bytes: 48_000,
};
const NEW: AccountExport = {
  id: 'exp_2',
  created_at: '2026-12-02T10:00:00.000Z',
  expires_at: '2026-12-09T10:00:00.000Z',
  bytes: 512,
};

function open(routes: Record<string, Responder>, hash = '#/settings/account') {
  return renderSignedIn({
    hash,
    routes: { 'GET /account': () => json(200, ACCOUNT), ...routes },
  });
}

async function shown() {
  return within(await screen.findByRole('region', { name: 'Export my data' }));
}

function card() {
  return within(screen.getByRole('region', { name: 'Export my data' }));
}

describe('v3 export my data (REQ-726)', () => {
  it('REQ-726: making an export shows progress, then the file to download', async () => {
    const user = userEvent.setup();
    let listed: AccountExport[] = [OLD];
    const gate: { finish?: () => void } = {};
    const view = open({
      'GET /account/exports': () => json(200, { exports: listed }),
      'POST /account/export': () =>
        new Promise<Response>((resolve) => {
          gate.finish = () => {
            listed = [NEW, OLD];
            resolve(json(201, { ...NEW, emailed: false }));
          };
        }),
    });
    await pageHeading('Account');
    await screen.findByRole('list', { name: 'Your exports' });
    expect(await axeViolations(document.body)).toEqual([]);
    await user.click(card().getByRole('button', { name: 'Export my data' }));
    expect(await card().findByText(/Gathering your data/)).toBeInTheDocument();
    expect(card().getByRole('button', { name: 'Preparing your export...' })).toBeDisabled();
    gate.finish?.();
    expect(await card().findByText('Your export is ready below.')).toBeInTheDocument();
    await waitFor(() => {
      expect(card().getAllByRole('listitem')).toHaveLength(2);
    });
    const [first] = card().getAllByRole('link', { name: /^Download/ });
    expect(first).toHaveAttribute('href', '/account/exports/exp_2');
    expect(first).toHaveAttribute('download');
    expect(card().getByText(/512 bytes/)).toBeInTheDocument();
    expect(card().getByText(/47 KB/)).toBeInTheDocument();
    expect(
      view.calls.filter((c) => c.method === 'POST' && c.path === '/account/export'),
    ).toHaveLength(1);
  });

  it('REQ-726: an emailed export says the link is on its way', async () => {
    const user = userEvent.setup();
    open({
      'GET /account/exports': () => json(200, { exports: [] }),
      'POST /account/export': () => json(201, { ...NEW, emailed: true }),
    });
    await pageHeading('Account');
    await user.click((await shown()).getByRole('button', { name: 'Export my data' }));
    expect(await card().findByText(/on its way to your email/)).toBeInTheDocument();
  });

  it('REQ-726: the email link picks out its export and moves focus to it', async () => {
    open(
      { 'GET /account/exports': () => json(200, { exports: [NEW, OLD] }) },
      '#/settings/account?export=exp_1',
    );
    await pageHeading('Account');
    const asked = await (await shown()).findByText(/from your email/);
    const row = within(asked.closest('li') ?? document.body);
    await waitFor(() => {
      expect(row.getByRole('link', { name: /^Download/ })).toHaveFocus();
    });
    await waitFor(() => {
      expect(window.location.hash).toBe('#/settings/account');
    });
  });

  it('REQ-726: an email link to a lapsed export says so', async () => {
    open(
      { 'GET /account/exports': () => json(200, { exports: [NEW] }) },
      '#/settings/account?export=exp_gone',
    );
    await pageHeading('Account');
    expect(await (await shown()).findByRole('alert')).toHaveTextContent(/has expired/);
  });

  it('REQ-726: a second export within the hour shows the api reason', async () => {
    const user = userEvent.setup();
    open({
      'GET /account/exports': () => json(200, { exports: [OLD] }),
      'POST /account/export': () =>
        apiError(429, 'rate_limited', 'One export an hour; try again later'),
    });
    await pageHeading('Account');
    await user.click((await shown()).getByRole('button', { name: 'Export my data' }));
    expect(await screen.findByText(/One export an hour/)).toBeInTheDocument();
  });

  it('REQ-726: an api without exports shows no export card', async () => {
    const view = open({
      'GET /account/exports': () => apiError(404, 'not_found', 'Not found'),
    });
    await pageHeading('Account');
    await waitFor(() => {
      expect(view.calls.some((c) => c.path === '/account/exports')).toBe(true);
    });
    expect(screen.queryByRole('region', { name: 'Export my data' })).not.toBeInTheDocument();
  });

  it('REQ-726: a failed list read offers a retry before any new export', async () => {
    const user = userEvent.setup();
    let fail = true;
    open({
      'GET /account/exports': () =>
        fail ? apiError(500, 'internal', 'Something broke') : json(200, { exports: [OLD] }),
    });
    await pageHeading('Account');
    const region = await shown();
    expect(await region.findByText(/Something broke/)).toBeInTheDocument();
    expect(region.queryByRole('button', { name: 'Export my data' })).not.toBeInTheDocument();
    fail = false;
    await user.click(region.getByRole('button', { name: 'Try again' }));
    expect(await region.findByRole('button', { name: 'Export my data' })).toBeEnabled();
    expect(region.getByRole('list', { name: 'Your exports' })).toBeInTheDocument();
  });

  it('REQ-726: account edits leave the export list alone, and it leaves the cache with the page', async () => {
    const view = open({ 'GET /account/exports': () => json(200, { exports: [OLD] }) });
    await pageHeading('Account');
    await (await shown()).findByRole('list', { name: 'Your exports' });
    const reads = () => view.calls.filter((c) => c.path === '/account/exports').length;
    const before = reads();
    await view.queryClient.invalidateQueries({ queryKey: ['account'] });
    await waitFor(() => {
      expect(view.calls.filter((c) => c.path === '/account').length).toBeGreaterThan(1);
    });
    expect(reads()).toBe(before);
    window.location.hash = '#/settings/appearance';
    await pageHeading('Appearance');
    await waitFor(() => {
      expect(view.queryClient.getQueryCache().findAll({ queryKey: ['account-exports'] })).toEqual(
        [],
      );
    });
  });
});
