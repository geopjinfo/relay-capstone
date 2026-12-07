// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const CODE = 'Q'.repeat(40) + 'a-_';
const HASH = `#/link/teams/${CODE}`;
const TENANT = '11111111-2222-3333-4444-555555555555';
const AAD = 'aaaaaaaa-0000-4000-8000-00000000000a';
const PREVIEW = {
  tenant_id: TENANT,
  aad_object_id: AAD,
  user_name: 'Ana Lima',
  expires_at: '2026-12-06T10:10:00.000Z',
};
const LINK = { tenant_id: TENANT, aad_object_id: AAD, linked_at: '2026-12-06T10:01:00.000Z' };
const invalid = () =>
  json(422, {
    error: { code: 'teams_link_invalid', message: 'This link is unknown', request_id: 'r' },
  });

const bodyOf = (c: Recorded): unknown => JSON.parse(c.body ?? 'null');

function routes(over: Record<string, Responder> = {}): Record<string, Responder> {
  return {
    'POST /teams/links/preview': () => json(200, PREVIEW),
    'POST /teams/links': () => json(201, LINK),
    ...over,
  };
}

it('REQ-462: the link page shows whose Teams account the code is for, warns, and links only on confirm', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({ hash: HASH, routes: routes() });
  const heading = await screen.findByRole('heading', { name: 'Link your Teams account' });
  const account = await screen.findByRole('list', { name: 'Teams account' });
  expect(account.textContent).toContain('Ana Lima');
  expect(account.textContent).toContain(AAD);
  expect(account.textContent).toContain(TENANT);
  expect(account.querySelector('time')).toHaveAttribute('datetime', PREVIEW.expires_at);
  expect(screen.getByText(/Only link your own Teams account/)).toBeVisible();
  await waitFor(() => {
    expect(heading).toHaveFocus();
  });
  const preview = calls.filter((c) => c.path === '/teams/links/preview');
  expect(preview.map((c) => bodyOf(c))).toEqual([{ code: CODE }]);
  // Nothing is spent by looking.
  expect(calls.some((c) => c.method === 'POST' && c.path === '/teams/links')).toBe(false);
  expect(await axeViolations(document.body)).toEqual([]);

  await user.click(screen.getByRole('button', { name: 'Link this Teams account' }));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'Linked. Approve and Reject in Teams as Ana Lima now decide as you',
  );
  const sent = calls.filter((c) => c.method === 'POST' && c.path === '/teams/links');
  // The confirm names the account shown, so the api refuses a code for any other.
  expect(sent.map((c) => bodyOf(c))).toEqual([
    { code: CODE, tenant_id: TENANT, aad_object_id: AAD },
  ]);
  expect(screen.getByRole('link', { name: 'Go to the approvals inbox' })).toHaveAttribute(
    'href',
    '#/approvals',
  );
  expect(document.title).toBe('Link Teams · Relay');
});

it('REQ-462: an unknown, spent or expired code says to press in Teams again, and offers nothing to link', async () => {
  renderSignedIn({ hash: HASH, routes: routes({ 'POST /teams/links/preview': invalid }) });
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'This link is unknown, already used or expired',
  );
  expect(screen.queryByRole('button', { name: 'Link this Teams account' })).toBeNull();
});

it('REQ-462: a code refused at confirm (spent meanwhile, or for another account) ends the same way', async () => {
  const user = userEvent.setup();
  renderSignedIn({ hash: HASH, routes: routes({ 'POST /teams/links': invalid }) });
  await user.click(await screen.findByRole('button', { name: 'Link this Teams account' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'This link is unknown, already used or expired',
  );
});

it('REQ-462: with Teams approvals off the page says so, and a failed confirm can be sent again', async () => {
  const off = renderSignedIn({
    hash: HASH,
    routes: routes({
      'POST /teams/links/preview': () =>
        json(404, { error: { code: 'not_found', message: 'Route not found', request_id: 'r' } }),
    }),
  });
  expect(await screen.findByText(/Teams approvals aren’t turned on/)).toBeVisible();
  off.unmount();

  const user = userEvent.setup();
  let fail = true;
  renderSignedIn({
    hash: HASH,
    routes: routes({
      'POST /teams/links': () =>
        fail
          ? json(500, { error: { code: 'internal', message: 'boom', request_id: 'r' } })
          : json(201, LINK),
    }),
  });
  await user.click(await screen.findByRole('button', { name: 'Link this Teams account' }));
  expect(await screen.findByRole('alert')).toBeVisible();
  fail = false;
  await user.click(screen.getByRole('button', { name: 'Link this Teams account' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Linked.');
});

it('REQ-462: a token tab gets Page not found and never calls the link routes', async () => {
  const { calls } = renderConsole({ hash: HASH });
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeVisible();
  expect(calls.some((c) => c.path.startsWith('/teams/'))).toBe(false);
});
