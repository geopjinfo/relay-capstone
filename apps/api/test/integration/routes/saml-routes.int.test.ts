import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { AuthMethods } from '@relay/contract';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { startMockSamlIdp, strangerKey, type MockSamlIdp } from '../../support/mock-saml.js';

// REQ-737 part one: install-wide SAML sign-in, as a browser and an IdP would drive it.
const PUBLIC_URL = 'https://relay.test';
const ACS = `${PUBLIC_URL}/auth/saml/acs`;
const SP = `${PUBLIC_URL}/auth/saml/metadata`;
const MFA = 'https://refeds.org/profile/mfa';
const FLOW_SET =
  /^__Host-relay_saml=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}\.[1-9][0-9]{0,6}\.[0-9]{10}; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=None$/;
const FLOW_CLEARED = '__Host-relay_saml=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None';

const setCookies = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

let idp: MockSamlIdp;
let h: ApiHarness;
const logLines: string[] = [];
let seq = 0;

beforeAll(async () => {
  idp = startMockSamlIdp({ spEntityId: SP, acsUrl: ACS });
  h = await startApi({
    logger: pino({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    env: {
      RELAY_PROFILE: 'production',
      RELAY_DEMO_TOKEN: '',
      RELAY_DEMO_TOKEN_DISABLED: 'true',
      RELAY_SAML_LOGIN: 'true',
      RELAY_SAML_ENTRY_POINT: idp.entryPoint,
      RELAY_SAML_IDP_ISSUER: idp.issuer,
      RELAY_SAML_IDP_CERT: idp.publicKey,
      RELAY_SAML_EMAIL_ATTRIBUTE: 'email',
      RELAY_SAML_NAME_ATTRIBUTE: 'displayName',
      RELAY_PUBLIC_URL: PUBLIC_URL,
    },
  });
});
afterAll(async () => {
  await h.close();
});

async function ssoUser(): Promise<{ id: string; email: string }> {
  seq += 1;
  const email = `saml${String(seq)}@example.com`;
  const admin = createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: createArgon2Hasher(),
  });
  const res = await admin.createSsoOnly({
    email,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'editor',
  });
  if (!res.ok) throw new Error(res.error.message);
  return { id: res.value.userId, email };
}

async function start() {
  const res = await h.app.inject({ method: 'GET', url: '/auth/saml/start' });
  expect(res.statusCode, res.body).toBe(302);
  const [flow] = setCookies(res.headers['set-cookie']);
  return { location: String(res.headers.location), flow: flow ?? '' };
}

const post = (body: string, cookie: string | undefined) =>
  h.app.inject({
    method: 'POST',
    url: '/auth/saml/acs',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(cookie === undefined ? {} : { cookie: cookie.split(';')[0] ?? '' }),
    },
    payload: body,
  });

describe('SAML sign-in (REQ-737 part one)', () => {
  it('REQ-737: start sends the browser to the IdP with an AuthnRequest and a SameSite=None flow cookie', async () => {
    const { location, flow } = await start();
    expect(location.startsWith(`${idp.entryPoint}?`)).toBe(true);
    const asked = idp.read(location);
    expect(asked.requestId).toMatch(/^_[A-Za-z0-9_-]{43}$/);
    expect(flow).toMatch(FLOW_SET);
    expect(flow.split('=')[1]?.startsWith(asked.relayState)).toBe(true);
    const methods = await h.app.inject({ method: 'GET', url: '/auth/methods' });
    expect(AuthMethods.parse(JSON.parse(methods.body))).toMatchObject({ saml: true });
  });

  it('REQ-737: a signed response with a second factor signs a known user in, once', async () => {
    const user = await ssoUser();
    const { location, flow } = await start();
    const body = idp.respond(location, {
      nameId: `saml-sub-${user.id}`,
      email: user.email.toUpperCase(),
      name: 'Saml Person',
      context: MFA,
    });
    const res = await post(body, flow);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/');
    const cookies = setCookies(res.headers['set-cookie']);
    expect(cookies.some((c) => c.startsWith('__Host-relay_session='))).toBe(true);
    expect(cookies).toContain(FLOW_CLEARED);
    const identity = await h.db
      .selectFrom('user_identities')
      .select(['user_id', 'issuer', 'subject'])
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(identity).toEqual({
      user_id: user.id,
      issuer: idp.issuer,
      subject: `saml-sub-${user.id}`,
    });
    const audit = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('area', '=', 'auth')
      .where('action', '=', 'login')
      .where('target_id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(audit.summary).toMatchObject({ method: 'saml', linked: true });
    // The session it opened works on platform routes, with SAML the only way in.
    const session = cookies.find((c) => c.startsWith('__Host-relay_session='))?.split(';')[0];
    const me = await h.app.inject({
      method: 'GET',
      url: '/auth/session',
      headers: { cookie: session ?? '' },
    });
    expect(me.statusCode).toBe(200);
    const workflows = await h.app.inject({
      method: 'GET',
      url: '/workflows',
      headers: { cookie: session ?? '' },
    });
    expect(workflows.statusCode).toBe(200);
    // The same post again, cookie and all, is a replay.
    const again = await post(body, flow);
    expect(again.headers.location).toBe('/console/#/sign-in?error=sso_failed');
    // Nothing the IdP sent reaches a log line.
    expect(logLines.filter((l) => l.includes('SAMLResponse'))).toEqual([]);
  });

  it('REQ-737: one factor, a forged signature, another audience or recipient, a transient NameID, a wrong RelayState, an unsolicited or expired response and a missing cookie are refused', async () => {
    const user = await ssoUser();
    const account = { nameId: `saml-x-${user.id}`, email: user.email, context: MFA };
    const cases: [string, (location: string) => string, boolean][] = [
      ['mfa_required', (l) => idp.respond(l, { ...account, context: undefined }), true],
      ['sso_failed', (l) => idp.respond(l, { ...account, signWith: strangerKey() }), true],
      ['sso_failed', (l) => idp.respond(l, { ...account, audience: 'https://other.test' }), true],
      ['sso_failed', (l) => idp.respond(l, { ...account, issuer: 'https://evil.test' }), true],
      ['sso_failed', (l) => idp.respond(l, { ...account, inResponseTo: null }), true],
      ['sso_failed', (l) => idp.respond(l, { ...account, inResponseTo: '_other' }), true],
      ['sso_failed', (l) => idp.respond(l, { ...account, validMinutes: -10 }), true],
      [
        'sso_failed',
        (l) => idp.respond(l, { ...account, recipient: 'https://other.test/auth/saml/acs' }),
        true,
      ],
      [
        'sso_failed',
        (l) =>
          idp.respond(l, {
            ...account,
            nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
          }),
        true,
      ],
      [
        'sso_failed',
        (l) => idp.respond(l, account).replace(/RelayState=[^&]*/, 'RelayState=forged'),
        true,
      ],
      ['sso_failed', (l) => idp.respond(l, account), false],
    ];
    for (const [reason, respond, withCookie] of cases) {
      const { location, flow } = await start();
      const res = await post(respond(location), withCookie ? flow : undefined);
      expect(res.statusCode).toBe(302);
      expect(res.headers.location, reason).toBe(`/console/#/sign-in?error=${reason}`);
      expect(setCookies(res.headers['set-cookie'])).toEqual([FLOW_CLEARED]);
    }
    const linked = await h.db
      .selectFrom('user_identities')
      .select('user_id')
      .where('user_id', '=', user.id)
      .execute();
    expect(linked).toEqual([]);
  });

  it('REQ-737: an unknown person is not created; a post that is not an IdP form fails', async () => {
    const { location, flow } = await start();
    const res = await post(
      idp.respond(location, { nameId: 'nobody', email: 'nobody@example.com', context: MFA }),
      flow,
    );
    expect(res.headers.location).toBe('/console/#/sign-in?error=no_account');
    const json = await h.app.inject({
      method: 'POST',
      url: '/auth/saml/acs',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(json.headers.location).toBe('/console/#/sign-in?error=sso_failed');
  });

  it('REQ-737: the metadata names Relay as a service provider with its ACS', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/auth/saml/metadata' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/samlmetadata+xml; charset=utf-8');
    expect(res.body).toContain(`entityID="${SP}"`);
    expect(res.body).toContain(`Location="${ACS}"`);
    expect(res.body).toContain('WantAssertionsSigned="true"');
  });
});
