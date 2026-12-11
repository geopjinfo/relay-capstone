// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyOrgs, OrgDomain, OrgSso } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const OWNER_ORGS: MyOrgs = {
  orgs: [
    {
      id: 'org_1',
      slug: 'acme',
      name: 'Acme',
      role: 'owner',
      personal: false,
      workspaces: [
        { id: 'ws_1', slug: 'prod', name: 'Production', role: 'owner', archived: false },
      ],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};

const ADMIN_ORGS: MyOrgs = {
  orgs: [
    {
      id: 'org_1',
      slug: 'acme',
      name: 'Acme',
      role: 'admin',
      personal: false,
      workspaces: [
        { id: 'ws_1', slug: 'prod', name: 'Production', role: 'admin', archived: false },
      ],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};

const FLAGS_ON = {
  profile: 'production',
  flags: [
    {
      name: 'RELAY_TENANCY',
      value: true,
      source: 'env',
      graded: 'forced_off',
      description: 'Tenancy',
    },
    {
      name: 'RELAY_ORG_SSO',
      value: true,
      source: 'env',
      graded: 'forced_off',
      description: 'Org SSO',
    },
  ],
};

const FLAGS_TENANCY_ONLY = {
  ...FLAGS_ON,
  flags: [FLAGS_ON.flags[0]],
};

const VERIFIED: OrgDomain = {
  domain: 'acme.com',
  verified: true,
  verified_at: '2026-12-10T09:00:00.000Z',
  txt_name: '_relay-challenge.acme.com',
  txt_value: 'relay-domain-verification=old',
};

const PENDING: OrgDomain = {
  domain: 'example.com',
  verified: false,
  verified_at: null,
  txt_name: '_relay-challenge.example.com',
  txt_value: 'relay-domain-verification=abc123',
};

const EMPTY_SSO: OrgSso = {
  provider: 'none',
  issuer: null,
  client_id: null,
  secret_set: false,
  saml: null,
  saml_sp: null,
  join_role: 'viewer',
  mfa: 'amr',
  enforced: false,
  break_glass: [
    {
      user_id: 'usr_1',
      email: 'ada@acme.com',
      display_name: 'Ada Owner',
      has_password: true,
      has_totp: true,
      ready: true,
    },
  ],
  domains: [],
  updated_at: null,
};

const NOT_READY_OWNERS: OrgSso['break_glass'] = [
  {
    user_id: 'usr_2',
    email: 'bo@acme.com',
    display_name: null,
    has_password: true,
    has_totp: false,
    ready: false,
  },
  {
    user_id: 'usr_3',
    email: 'cy@acme.com',
    display_name: 'Cy',
    has_password: true,
    has_totp: true,
    ready: false,
  },
];

const OIDC_SSO: OrgSso = {
  ...EMPTY_SSO,
  provider: 'oidc',
  issuer: 'https://id.acme.com',
  client_id: 'relay-console',
  secret_set: true,
  join_role: 'editor',
  mfa: 'idp',
  domains: [VERIFIED],
};

const SAML_SSO: OrgSso = {
  ...EMPTY_SSO,
  provider: 'saml',
  saml: {
    entry_point: 'https://login.example.com/sso',
    idp_issuer: 'https://login.example.com/metadata',
    idp_certs: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
  },
  saml_sp: {
    entity_id: 'https://relay.example.com/auth/sso/saml/org_1',
    acs_url: 'https://relay.example.com/auth/sso/saml/acs',
  },
  join_role: 'approver',
  mfa: 'amr',
};

function open(routes: Record<string, Responder>) {
  return renderSignedIn({
    hash: '#/settings/admin/sso',
    routes: {
      'GET /ops/flags': () => json(200, FLAGS_ON),
      'GET /me/orgs': () => json(200, OWNER_ORGS),
      ...routes,
    },
  });
}

function sentBody(calls: Recorded[], method: string): unknown {
  return JSON.parse(calls.find((call) => call.method === method)?.body ?? 'null');
}

describe('Admin org SSO (REQ-736)', () => {
  it('REQ-736: the SSO section shows only with org SSO on', async () => {
    const off = renderSignedIn({
      hash: '#/settings/admin',
      routes: { 'GET /ops/flags': () => json(200, FLAGS_TENANCY_ONLY) },
    });
    await pageHeading('Admin');
    const nav = within(screen.getByRole('navigation', { name: 'Admin' }));
    expect(nav.queryByRole('link', { name: 'Single sign-on' })).not.toBeInTheDocument();
    expect(off.calls.some((call) => call.path === '/orgs/acme/sso')).toBe(false);
    off.unmount();

    renderSignedIn({
      hash: '#/settings/admin',
      routes: { 'GET /ops/flags': () => json(200, FLAGS_ON) },
    });
    await pageHeading('Admin');
    await waitFor(() => {
      expect(
        within(screen.getByRole('navigation', { name: 'Admin' })).getByRole('link', {
          name: 'Single sign-on',
        }),
      ).toBeInTheDocument();
    });
  });

  it('REQ-736, REQ-437: Find a setting finds Single sign-on only with org SSO on', async () => {
    const user = userEvent.setup();
    const off = renderSignedIn({
      hash: '#/settings/admin',
      routes: { 'GET /ops/flags': () => json(200, FLAGS_TENANCY_ONLY) },
    });
    await pageHeading('Admin');
    let nav = within(screen.getByRole('navigation', { name: 'Admin' }));
    await user.type(nav.getByRole('searchbox', { name: 'Find a setting' }), 'sign-on');
    expect(nav.getByText('No settings match “sign-on”.')).toBeInTheDocument();
    off.unmount();

    renderSignedIn({
      hash: '#/settings/admin',
      routes: { 'GET /ops/flags': () => json(200, FLAGS_ON) },
    });
    await pageHeading('Admin');
    nav = within(screen.getByRole('navigation', { name: 'Admin' }));
    await waitFor(() => {
      expect(nav.getByRole('link', { name: 'Single sign-on' })).toBeInTheDocument();
    });
    await user.type(nav.getByRole('searchbox', { name: 'Find a setting' }), 'sign-on');
    expect(nav.getByRole('link', { name: 'Single sign-on' })).toBeInTheDocument();
    expect(nav.queryByRole('link', { name: 'Members and roles' })).not.toBeInTheDocument();
  });

  it('REQ-736: an owner sets an OIDC provider; the secret can be left out once stored', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /orgs/acme/sso': () => json(200, OIDC_SSO),
      'PUT /orgs/acme/sso': () => json(200, OIDC_SSO),
    });
    await pageHeading('Single sign-on');
    expect(await screen.findByText(/secret stored/)).toBeInTheDocument();
    expect(screen.getByLabelText('Client secret')).toHaveAccessibleDescription(
      'Leave empty to keep the stored secret',
    );

    await user.clear(screen.getByLabelText('Issuer'));
    await user.type(screen.getByLabelText('Issuer'), 'https://login.acme.com');
    await user.clear(screen.getByLabelText('Client ID'));
    await user.type(screen.getByLabelText('Client ID'), 'relay-web');
    await user.selectOptions(screen.getByLabelText('Role for people who join this way'), 'viewer');
    await user.click(screen.getByRole('button', { name: 'Save provider' }));

    await waitFor(() => {
      expect(sentBody(view.calls, 'PUT')).toEqual({
        protocol: 'oidc',
        issuer: 'https://login.acme.com',
        client_id: 'relay-web',
        join_role: 'viewer',
        mfa: 'idp',
      });
    });
    expect(await screen.findByText('Provider saved.')).toBeInTheDocument();
  });

  it('REQ-736: a typed client secret is sent once and never kept in the query cache', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /orgs/acme/sso': () => json(200, OIDC_SSO),
      'PUT /orgs/acme/sso': () => json(200, OIDC_SSO),
    });
    await pageHeading('Single sign-on');
    await user.type(await screen.findByLabelText('Client secret'), 'placeholder-client-secret');
    await user.click(screen.getByRole('button', { name: 'Save provider' }));
    expect(await screen.findByText('Provider saved.')).toBeInTheDocument();
    expect(sentBody(view.calls, 'PUT')).toMatchObject({
      client_secret: 'placeholder-client-secret',
    });
    const kept = JSON.stringify([
      view.queryClient
        .getMutationCache()
        .getAll()
        .map((m) => [m.state.variables, m.state.data]),
      view.queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ]);
    expect(kept).not.toContain('placeholder-client-secret');
  });

  it('REQ-736: switching protocol clears a typed client secret', async () => {
    const user = userEvent.setup();
    open({ 'GET /orgs/acme/sso': () => json(200, OIDC_SSO) });
    await pageHeading('Single sign-on');
    const secret = await screen.findByLabelText('Client secret');
    expect(secret).toHaveAttribute('autocomplete', 'new-password');
    await user.type(secret, 'placeholder-client-secret');
    await user.click(screen.getByRole('radio', { name: 'SAML' }));
    await user.click(screen.getByRole('radio', { name: 'OIDC' }));
    expect(screen.getByLabelText('Client secret')).toHaveValue('');
  });

  it('REQ-736: a SAML provider shows what to give the IdP', async () => {
    open({ 'GET /orgs/acme/sso': () => json(200, SAML_SSO) });
    await pageHeading('Single sign-on');
    const provider = within(await screen.findByRole('region', { name: 'Provider' }));
    expect(provider.getByText('https://login.example.com/sso')).toBeInTheDocument();
    expect(provider.getByText('Entity ID')).toBeInTheDocument();
    expect(provider.getByText('https://relay.example.com/auth/sso/saml/org_1')).toBeInTheDocument();
    expect(provider.getByRole('button', { name: 'Copy SAML entity ID' })).toBeInTheDocument();
    expect(provider.getByText('ACS URL')).toBeInTheDocument();
    expect(provider.getByText('https://relay.example.com/auth/sso/saml/acs')).toBeInTheDocument();
    expect(provider.getByRole('button', { name: 'Copy SAML ACS URL' })).toBeInTheDocument();
  });

  it('REQ-736: a pending domain shows its TXT record and verifies', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    let sso = { ...EMPTY_SSO, domains: [PENDING] };
    open({
      'GET /orgs/acme/sso': () => json(200, sso),
      'POST /orgs/acme/sso/domains/example.com/verify': () => {
        attempts += 1;
        if (attempts === 1) return apiError(400, 'txt_missing', 'TXT record was not found.');
        const verified = { ...PENDING, verified: true, verified_at: '2026-12-10T10:00:00.000Z' };
        sso = { ...sso, domains: [verified] };
        return json(200, verified);
      },
    });
    await pageHeading('Single sign-on');
    const domains = within(await screen.findByRole('region', { name: 'Domains' }));
    expect(domains.getByText('_relay-challenge.example.com')).toBeInTheDocument();
    expect(domains.getByText('relay-domain-verification=abc123')).toBeInTheDocument();

    await user.click(domains.getByRole('button', { name: 'Verify example.com' }));
    expect(await domains.findByText('TXT record was not found.')).toBeInTheDocument();
    expect(domains.getByText('Waiting for DNS')).toBeInTheDocument();

    await user.click(domains.getByRole('button', { name: 'Verify example.com' }));
    expect(await domains.findByText('Verified')).toBeInTheDocument();
  });

  it('REQ-736: enforcing SSO explains the break-glass owner before it is sent', async () => {
    const user = userEvent.setup();
    const noDomain = open({ 'GET /orgs/acme/sso': () => json(200, { ...OIDC_SSO, domains: [] }) });
    await pageHeading('Single sign-on');
    expect(
      await screen.findByText('Add and verify a domain before enforcing SSO.'),
    ).toBeInTheDocument();
    expect(noDomain.calls.some((call) => call.method === 'PATCH')).toBe(false);
    noDomain.unmount();

    const view = open({
      'GET /orgs/acme/sso': () => json(200, OIDC_SSO),
      'PATCH /orgs/acme/sso': () => json(200, { ...OIDC_SSO, enforced: true }),
    });
    await pageHeading('Single sign-on');
    await user.click(await screen.findByRole('button', { name: 'Enforce SSO' }));
    expect(view.calls.some((call) => call.method === 'PATCH')).toBe(false);
    expect(
      await screen.findByText(
        /If the provider fails, Ada Owner can still sign in with a password and an authenticator code/,
      ),
    ).toBeInTheDocument();
    const dialog = within(screen.getByRole('alertdialog'));
    expect(dialog.getByText(/acme.com/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Enforce SSO' }));
    await waitFor(() => {
      expect(sentBody(view.calls, 'PATCH')).toEqual({ enforced: true });
    });
  });

  it('REQ-736: Enforce waits for a ready break-glass owner and lists what each owner lacks', async () => {
    const view = open({
      'GET /orgs/acme/sso': () => json(200, { ...OIDC_SSO, break_glass: NOT_READY_OWNERS }),
    });
    await pageHeading('Single sign-on');
    const owners = within(await screen.findByRole('region', { name: 'Break-glass owners' }));
    const rows = owners.getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'bo@acme.comNeeds an authenticator app.Not ready',
      'Cycy@acme.comNeeds a verified email on an active account that no other org holds to SSO.Not ready',
    ]);
    expect(
      screen.getByText(
        'Before enforcing SSO, an owner needs a password, an authenticator app and a verified email.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Enforce SSO' })).toBeDisabled();
    expect(view.calls.some((call) => call.method === 'PATCH')).toBe(false);
  });

  it('REQ-736: a refused enforce shows the api reason', async () => {
    const user = userEvent.setup();
    open({
      'GET /orgs/acme/sso': () => json(200, OIDC_SSO),
      'PATCH /orgs/acme/sso': () =>
        json(400, {
          error: {
            code: 'invalid_request',
            message:
              'Before enforcing SSO, an owner needs a password, an authenticator app and a verified email.',
          },
        }),
    });
    await pageHeading('Single sign-on');
    await user.click(await screen.findByRole('button', { name: 'Enforce SSO' }));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Enforce SSO' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Before enforcing SSO, an owner needs a password',
    );
  });

  it('REQ-736: enforced SSO with no ready owner warns', async () => {
    open({
      'GET /orgs/acme/sso': () =>
        json(200, { ...OIDC_SSO, enforced: true, break_glass: NOT_READY_OWNERS }),
    });
    await pageHeading('Single sign-on');
    expect(
      await screen.findByText(/No owner is ready to sign in if the provider fails/),
    ).toBeInTheDocument();
  });

  it("REQ-736: an admin reads the page but can't change it", async () => {
    open({
      'GET /me/orgs': () => json(200, ADMIN_ORGS),
      'GET /orgs/acme/sso': () => json(200, OIDC_SSO),
    });
    await pageHeading('Single sign-on');
    expect(await screen.findByText(/OIDC/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save provider' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove provider' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add domain' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enforce SSO' })).not.toBeInTheDocument();
  });

  it('REQ-736: the page has no axe violations', async () => {
    open({ 'GET /orgs/acme/sso': () => json(200, { ...OIDC_SSO, domains: [VERIFIED, PENDING] }) });
    await pageHeading('Single sign-on');
    expect(await screen.findByRole('region', { name: 'Provider' })).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
