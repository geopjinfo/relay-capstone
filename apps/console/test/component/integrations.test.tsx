// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const ALL = [
  'RELAY_SCHEDULES',
  'RELAY_WEBHOOKS',
  'RELAY_SECRETS',
  'RELAY_CONNECTIONS',
  'RELAY_API_KEYS',
  'RELAY_EVENT_STREAM',
  'RELAY_OIDC_LOGIN',
  'RELAY_AI_GATEWAY',
  'RELAY_KNOWLEDGE_BASE',
  'RELAY_EXT_CATALOG',
] as const;

function flags(on: readonly string[], profile: 'production' | 'graded' = 'production') {
  return () =>
    json(200, {
      profile,
      flags: ALL.map((name) => ({
        name,
        value: on.includes(name),
        source: 'env',
        graded: 'forced_off',
        description: name,
      })),
    });
}

const card = async (name: string) => screen.findByRole('article', { name });

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

it('REQ-476: a signed-in session finds Integrations in the main nav and the page lists every integration', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({ routes: { 'GET /ops/flags': flags(ALL) } });
  const nav = within(await screen.findByRole('navigation', { name: 'Main' }));
  await user.click(await nav.findByRole('link', { name: 'Integrations' }));

  expect(window.location.hash).toBe('#/integrations');
  expect(await screen.findByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
  expect(document.title).toBe('Integrations · Relay');
  expect(nav.getByRole('link', { name: 'Integrations' })).toHaveAttribute('aria-current', 'page');
  expect(
    screen
      .getAllByRole('article')
      .map((article) => within(article).getByRole('heading').textContent),
  ).toEqual([
    'Inbound webhooks',
    'Schedules',
    'Outbound webhooks',
    'Secrets',
    'Connections',
    'Knowledge bases',
    'API keys',
    'Live run updates',
    'Single sign-on',
    'AI gateway',
  ]);
  for (const article of screen.getAllByRole('article'))
    expect(within(article).getByText('Ready')).toBeVisible();
  // Status comes from the boot flags the shell already read: no request of the page's own.
  expect(calls.filter(({ path }) => path === '/ops/flags')).toHaveLength(1);
  expect(await axeViolations(document.body)).toEqual([]);
});

const ADMIN_LINKS = [
  ['Inbound webhooks', 'Inbound webhooks', 'inbound-webhooks', false],
  ['Schedules', 'Schedules', 'schedules', false],
  ['Outbound webhooks', 'Outbound webhooks', 'outbound-webhooks', true],
  ['Secrets', 'Secrets', 'secrets', true],
  ['API keys', 'API keys', 'api-keys', true],
] as const;

it.each(ADMIN_LINKS)(
  'REQ-476: ready %s links to its Admin page',
  async (name, page, path, adminsOnly) => {
    renderSignedIn({ hash: '#/integrations', routes: { 'GET /ops/flags': flags(ALL) } });
    const article = within(await card(name));
    expect(article.getByRole('link', { name: `Open ${page} in Admin` })).toHaveAttribute(
      'href',
      `#/settings/admin/${path}`,
    );
    // A viewer sees why on the Admin page itself (REQ-437); the card says so up front.
    expect(article.queryByText('Admins and owners manage it.') !== null).toBe(adminsOnly);
  },
);

it.each(['Connections', 'Knowledge bases', 'Live run updates', 'Single sign-on', 'AI gateway'])(
  'REQ-476: %s has no console page, so its card carries only the docs link',
  async (name) => {
    renderSignedIn({ hash: '#/integrations', routes: { 'GET /ops/flags': flags(ALL) } });
    const article = within(await card(name));
    expect(article.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      expect.stringMatching(
        /^https:\/\/github\.com\/geopjinfo\/relay-capstone\/blob\/main\/docs\/RUNBOOK\.md#/,
      ),
    ]);
  },
);

it('REQ-476: every card links to its runbook section in a new tab and says so', async () => {
  renderSignedIn({ hash: '#/integrations', routes: { 'GET /ops/flags': flags(ALL) } });
  const docs = within(await card('Schedules')).getByRole('link', {
    name: 'How it works: Schedules (opens in a new tab)',
  });
  expect(docs).toHaveAttribute(
    'href',
    'https://github.com/geopjinfo/relay-capstone/blob/main/docs/RUNBOOK.md#schedules',
  );
  expect(docs).toHaveAttribute('target', '_blank');
  expect(docs).toHaveAttribute('rel', 'noreferrer');
  for (const article of screen.getAllByRole('article'))
    expect(
      within(article).getByRole('link', { name: /^How it works: .+ \(opens in a new tab\)$/ }),
    ).toBeVisible();
});

it('REQ-476: lists connected integrations first', async () => {
  renderSignedIn({
    hash: '#/integrations',
    routes: { 'GET /ops/flags': flags(['RELAY_SCHEDULES']) },
  });

  const groups = await screen.findAllByRole('heading', { level: 2 });
  expect(groups.map((heading) => heading.textContent)).toEqual(['Connected', 'Catalog']);
  const connected = within(screen.getByRole('region', { name: 'Connected' }));
  const catalog = within(screen.getByRole('region', { name: 'Catalog' }));
  expect(connected.getByText('2')).toBeVisible();
  expect(
    connected.getAllByRole('article').map((article) => article.getAttribute('aria-labelledby')),
  ).toEqual(['integration-inbound-webhooks', 'integration-schedules']);
  expect(
    catalog.getAllByRole('article').map((article) => article.getAttribute('aria-labelledby')),
  ).toEqual([
    'integration-outbound-webhooks',
    'integration-secrets',
    'integration-connections',
    'integration-knowledge-bases',
    'integration-api-keys',
    'integration-event-stream',
    'integration-single-sign-on',
    'integration-ai-gateway',
  ]);
});

it('REQ-476: hides an empty group', async () => {
  renderSignedIn({ hash: '#/integrations', routes: { 'GET /ops/flags': flags(ALL) } });

  expect(await screen.findByRole('region', { name: 'Connected' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Connected', level: 2 })).toBeVisible();
  expect(screen.getByText('10')).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Catalog' })).toBeNull();
});

it('REQ-476: an integration that is off says what it needs and names the flags still off', async () => {
  renderSignedIn({
    hash: '#/integrations',
    routes: { 'GET /ops/flags': flags(['RELAY_CONNECTIONS', 'RELAY_SCHEDULES']) },
  });
  const connections = within(await card('Connections'));
  expect(connections.getByText('Off')).toBeVisible();
  expect(
    connections.getByText(
      'To use it: An operator turns on connections and the secrets store. Admins add them through the API.',
    ),
  ).toBeVisible();
  expect(connections.getByText('RELAY_CONNECTIONS, RELAY_SECRETS')).toBeVisible();
  expect(connections.getByText('RELAY_SECRETS', { selector: 'dd' })).toBeVisible();
  // No Admin link while off: the docs say how to turn it on.
  const outbound = within(await card('Outbound webhooks'));
  expect(outbound.queryByRole('link', { name: /in Admin/ })).toBeNull();
  expect(within(await card('Schedules')).getByText('Ready')).toBeVisible();
  // Inbound webhooks need no flag, so they are ready whatever the deployment turns on.
  expect(within(await card('Inbound webhooks')).getByText('Ready')).toBeVisible();
});

it('REQ-476: the Simple view keeps flag names behind Technical details', async () => {
  savePreference('view', 'simple');
  renderSignedIn({ hash: '#/integrations', routes: { 'GET /ops/flags': flags([]) } });
  const secrets = within(await card('Secrets'));
  expect(
    secrets.getByText('To use it: An operator turns on the secrets store and gives it a key.'),
  ).toBeVisible();
  for (const name of secrets.getAllByText('RELAY_SECRETS', { selector: 'dd' }))
    expect(name).not.toBeVisible();
  expect(secrets.getByText('Technical details')).toBeVisible();
  expect(await axeViolations(document.body)).toEqual([]);
});

it('REQ-476: under the graded profile production-only integrations say they are not in this deployment', async () => {
  renderSignedIn({ hash: '#/integrations', routes: { 'GET /ops/flags': flags([], 'graded') } });
  const gateway = within(await card('AI gateway'));
  expect(gateway.getByText('Not in this deployment')).toBeVisible();
  expect(gateway.queryByText(/^To use it:/)).toBeNull();
  expect(within(await card('Inbound webhooks')).getByText('Ready')).toBeVisible();
});

it('REQ-476: a failed flags read shows the error with a retry, not a guessed status', async () => {
  renderSignedIn({
    hash: '#/integrations',
    routes: { 'GET /ops/flags': () => apiError(500, 'internal_error', 'Internal error') },
  });
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
  expect(screen.queryByRole('article')).toBeNull();
});

it('REQ-476: a token tab has no Integrations link and the address is not found', async () => {
  renderConsole({ hash: '#/integrations' });
  expect(await screen.findByText(/page not found/i)).toBeInTheDocument();
  expect(
    within(screen.getByRole('navigation', { name: 'Main' })).queryByRole('link', {
      name: 'Integrations',
    }),
  ).toBeNull();
});

it('REQ-476: the page header counts what is ready, and the search keeps only matching integrations', async () => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: '#/integrations',
    routes: { 'GET /ops/flags': flags(['RELAY_SCHEDULES']) },
  });
  expect(await screen.findByText('2 ready · 8 more')).toBeVisible();
  const search = screen.getByRole('searchbox', { name: 'Search integrations' });
  await user.type(search, 'SCHEDULE');
  expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-labelledby'))).toEqual([
    'integration-schedules',
  ]);
  expect(screen.queryByRole('region', { name: 'Catalog' })).toBeNull();
  await user.clear(search);
  await user.type(search, 'zzz');
  expect(screen.queryAllByRole('article')).toEqual([]);
  expect(screen.getByText('No integration matches')).toBeVisible();
  expect(await axeViolations(document.body)).toEqual([]);
});
