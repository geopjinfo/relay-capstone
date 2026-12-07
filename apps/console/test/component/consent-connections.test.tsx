// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { consentNavigation } from '../../src/hooks/use-consent-connections.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const realGo = consentNavigation.go;
afterEach(() => {
  consentNavigation.go = realGo;
});

function flags(connections: boolean) {
  return () =>
    json(200, {
      profile: 'production',
      flags: ['RELAY_SECRETS', 'RELAY_CONNECTIONS'].map((name) => ({
        name,
        value: name === 'RELAY_SECRETS' || connections,
        source: 'env',
        graded: 'forced_off',
        description: name,
      })),
    });
}

const summary = (name: string, type: string, status = 'unchecked') => ({
  name,
  type,
  status,
  current_version: 1,
  allowed_origins: ['https://graph.example.test'],
  idempotency: 'unknown',
  last_checked_at: null,
  last_error: null,
  updated_at: '2026-12-06T00:00:00.000Z',
});

const detail = (name: string, consent: object, status = 'unchecked') => ({
  ...summary(name, 'oauth2_authorization_code', status),
  versions: [],
  consent,
});

function routes(opts: { role?: string; connections?: boolean } = {}) {
  let mailConsent: object = { status: 'granted', granted_at: '2026-12-06T00:00:00.000Z' };
  return {
    'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: opts.role ?? 'admin' }),
    'GET /ops/flags': flags(opts.connections ?? true),
    'GET /connections': () =>
      json(200, {
        connections: [
          summary('MAIL', 'oauth2_authorization_code'),
          summary('CRM', 'oauth2_authorization_code'),
          summary('PLAIN', 'bearer'),
        ],
      }),
    'GET /connections/MAIL': () => json(200, detail('MAIL', mailConsent)),
    'GET /connections/CRM': () => json(200, detail('CRM', { status: 'none' })),
    'POST /connections/CRM/consent': () =>
      json(200, { authorize_url: 'https://auth.example.test/authorize?state=s' }),
    'POST /connections/MAIL/disconnect': () => {
      mailConsent = {
        status: 'revoked',
        revoked_at: '2026-12-06T01:00:00.000Z',
        reason: 'disconnected',
      };
      return json(200, detail('MAIL', mailConsent));
    },
  };
}

// Queried afresh each time: the page re-renders the section as its reads land.
const section = async () => {
  await screen.findByRole('region', { name: 'Sign-in connections' });
  return within(screen.getByRole('region', { name: 'Sign-in connections' }));
};

it('REQ-466: an admin sees each sign-in connection with its consent, and Connect sends the browser to the provider', async () => {
  const user = userEvent.setup();
  const went: string[] = [];
  consentNavigation.go = (url) => {
    went.push(url);
  };
  const { calls } = renderSignedIn({ hash: '#/integrations', routes: routes() });
  await screen.findByRole('button', { name: 'Connect CRM' });
  const list = await section();
  expect(list.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
    'MAIL ConnectedDisconnect MAIL',
    'CRM Not connectedConnect CRM',
  ]);
  await user.click(list.getByRole('button', { name: 'Connect CRM' }));
  await waitFor(() => {
    expect(went).toEqual(['https://auth.example.test/authorize?state=s']);
  });
  expect(calls.some((c) => c.method === 'POST' && c.path === '/connections/CRM/consent')).toBe(
    true,
  );
  expect(await axeViolations(document.body)).toEqual([]);
});

it('REQ-466: Disconnect asks first, then drops the consent and shows it disconnected', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({ hash: '#/integrations', routes: routes() });
  await user.click(await screen.findByRole('button', { name: 'Disconnect MAIL' }));
  const dialog = within(await screen.findByRole('alertdialog', { name: 'Disconnect MAIL?' }));
  expect(calls.some((c) => c.path === '/connections/MAIL/disconnect')).toBe(false);
  await user.click(dialog.getByRole('button', { name: 'Disconnect' }));
  expect(await screen.findByRole('button', { name: 'Connect MAIL' })).toBeVisible();
  expect((await section()).getByText('Disconnected')).toBeVisible();
  expect(calls.filter((c) => c.path === '/connections/MAIL/disconnect')).toHaveLength(1);
});

it.each([
  ['granted', 'Connected MAIL. Steps that use it can now send with this sign-in.'],
  ['consent_denied', 'The provider declined, so MAIL is not connected.'],
  ['consent_version_changed', 'MAIL changed during the sign-in.'],
  ['consent_state_mismatch', 'That sign-in expired or was started in another tab.'],
  ['consent_exchange_failed', 'The provider turned down the sign-in for MAIL.'],
  ['consent_unavailable', 'ask an operator to check Relay’s public address.'],
])(
  'REQ-466: back from the provider with %s, the page says what happened',
  async (consent, says) => {
    renderSignedIn({
      hash: `#/integrations?connection=MAIL&consent=${consent}`,
      routes: routes(),
    });
    await screen.findByRole('button', { name: 'Disconnect MAIL' });
    expect((await section()).getByText(says, { exact: false })).toHaveAttribute('role', 'status');
  },
);

it.each([
  ['a member who is not an admin', { role: 'editor' }],
  ['a workspace with connections off', { connections: false }],
])('REQ-466: %s gets no sign-in section and no connections request', async (_who, opts) => {
  const { calls } = renderSignedIn({ hash: '#/integrations', routes: routes(opts) });
  expect(await screen.findByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
  await screen.findAllByRole('article');
  expect(screen.queryByRole('region', { name: 'Sign-in connections' })).toBeNull();
  expect(calls.some((c) => c.path.startsWith('/connections'))).toBe(false);
});

it.each(['valueOf', '__proto__', 'toString', 'something_else'])(
  'REQ-466: back with an outcome the callback never sends (%s), the page says nothing about it',
  async (consent) => {
    renderSignedIn({ hash: `#/integrations?connection=MAIL&consent=${consent}`, routes: routes() });
    await screen.findByRole('button', { name: 'Disconnect MAIL' });
    expect((await section()).queryByText(/MAIL\./)).toBeNull();
    expect((await section()).queryAllByRole('status').filter((el) => el.tagName === 'P')).toEqual(
      [],
    );
  },
);

it('REQ-466: an owner gets the section too, and each consent state reads in plain words with no button on a disabled connection', async () => {
  const base = routes({ role: 'owner' });
  renderSignedIn({
    hash: '#/integrations',
    routes: {
      ...base,
      'GET /connections': () =>
        json(200, {
          connections: ['RAN', 'ENDED', 'OFF'].map((n) => summary(n, 'oauth2_authorization_code')),
        }),
      'GET /connections/RAN': () =>
        json(
          200,
          detail('RAN', {
            status: 'revoked',
            revoked_at: '2026-12-06T01:00:00.000Z',
            reason: 'expired',
          }),
        ),
      'GET /connections/ENDED': () =>
        json(
          200,
          detail('ENDED', {
            status: 'revoked',
            revoked_at: '2026-12-06T01:00:00.000Z',
            reason: 'invalid_grant',
          }),
        ),
      'GET /connections/OFF': () =>
        json(
          200,
          detail('OFF', { status: 'granted', granted_at: '2026-12-06T00:00:00.000Z' }, 'disabled'),
        ),
    },
  });
  await screen.findByRole('button', { name: 'Connect ENDED' });
  const list = await section();
  expect(list.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
    'RAN Sign-in ran outConnect RAN',
    'ENDED Provider ended the sign-inConnect ENDED',
    'OFF Disabled',
  ]);
  const off = list.getAllByRole('listitem')[2];
  if (off === undefined) throw new Error('no third row');
  expect(within(off).queryByRole('button')).toBeNull();
});

it('REQ-466: after Disconnect the return sentence goes and focus moves to the new Connect button', async () => {
  const user = userEvent.setup();
  renderSignedIn({ hash: '#/integrations?connection=MAIL&consent=granted', routes: routes() });
  await user.click(await screen.findByRole('button', { name: 'Disconnect MAIL' }));
  const dialog = within(await screen.findByRole('alertdialog', { name: 'Disconnect MAIL?' }));
  await user.click(dialog.getByRole('button', { name: 'Disconnect' }));
  const connect = await screen.findByRole('button', { name: 'Connect MAIL' });
  await waitFor(() => {
    expect(connect).toHaveFocus();
  });
  expect((await section()).queryByText(/Connected MAIL\./)).toBeNull();
});

it('REQ-466: a token tab never reads connections', async () => {
  const { calls } = renderConsole({ hash: '#/integrations', routes: routes() });
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeVisible();
  expect(calls.some((c) => c.path.startsWith('/connections'))).toBe(false);
});
