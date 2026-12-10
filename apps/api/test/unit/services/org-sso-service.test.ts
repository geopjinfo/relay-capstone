import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type {
  BreakGlassOwnerRow,
  OrgAccess,
  OrgDomainRow,
  OrgSsoRepository,
  OrgSsoRow,
  SsoWrite,
} from '@relay/db';
import { orgSamlSp } from '../../../src/lib/saml-client.js';
import {
  createOrgSsoService,
  ssoSecretAad,
  type TxtResolver,
} from '../../../src/services/org-sso-service.js';

const ANA = { id: 'usr_ana' };
const ORG: OrgAccess = {
  orgId: 'org_acme',
  slug: 'acme',
  name: 'Acme',
  role: 'owner',
  personal: false,
};
const CHALLENGE = 'c'.repeat(32);

function setup(
  over: {
    role?: OrgAccess['role'] | null;
    multi?: boolean;
    domains?: OrgDomainRow[];
    write?: SsoWrite;
    dns?: Awaited<ReturnType<TxtResolver['txt']>>;
    row?: OrgSsoRow;
    publicUrl?: string | null;
    owners?: BreakGlassOwnerRow[];
  } = {},
) {
  const calls: unknown[][] = [];
  let domains = over.domains ?? [];
  const sso: OrgSsoRepository = {
    sso: () => Promise.resolve(over.row ?? null),
    domains: () => Promise.resolve(domains),
    putSso: (...args) => {
      calls.push(['putSso', ...args]);
      return Promise.resolve(over.write ?? 'done');
    },
    putSaml: (...args) => {
      calls.push(['putSaml', ...args]);
      return Promise.resolve(over.write ?? 'done');
    },
    enforce: () => Promise.resolve(over.write ?? 'done'),
    breakGlass: () => Promise.resolve(over.owners ?? []),
    deleteSso: () => Promise.resolve(over.write ?? 'done'),
    addDomain: (...args) => {
      calls.push(['addDomain', ...args]);
      domains = [{ domain: args[2], challenge: args[3], createdAt: new Date(0), verifiedAt: null }];
      return Promise.resolve(over.write ?? 'done');
    },
    verifyDomain: (...args) => {
      calls.push(['verifyDomain', ...args]);
      domains = domains.map((d) => ({ ...d, verifiedAt: new Date(1_000) }));
      return Promise.resolve(over.write ?? 'done');
    },
    removeDomain: () => Promise.resolve(over.write ?? 'done'),
  };
  const lookups: string[] = [];
  const service = createOrgSsoService({
    orgs: {
      orgBySlug: () =>
        Promise.resolve(over.role === null ? null : { ...ORG, role: over.role ?? 'owner' }),
    },
    multi: () => over.multi ?? true,
    samlSp: (orgId) => {
      const url = over.publicUrl === undefined ? 'https://relay.example' : over.publicUrl;
      return url === null ? null : orgSamlSp(url, orgId);
    },
    sso,
    sealer: {
      seal: (plaintext, aad) => {
        calls.push(['seal', plaintext.toString('utf8'), aad]);
        return { sealed: Buffer.from('sealed'), kekId: 'kek_1' };
      },
    },
    dns: {
      txt: (name) => {
        lookups.push(name);
        return Promise.resolve(over.dns ?? []);
      },
    },
    newChallenge: () => CHALLENGE,
  });
  return { service, calls, lookups };
}

const unverified: OrgDomainRow = {
  domain: 'acme.example',
  challenge: CHALLENGE,
  createdAt: new Date(0),
  verifiedAt: null,
};

describe('org SSO service (REQ-736)', () => {
  it('REQ-736: single mode refuses, a stranger reads not found, and a member is forbidden', async () => {
    expect(await setup({ multi: false }).service.get(ANA, 'acme')).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await setup({ role: null }).service.get(ANA, 'acme')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await setup({ role: 'member' }).service.get(ANA, 'acme')).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('REQ-736: an admin reads but only the owner writes', async () => {
    const admin = setup({ role: 'admin' });
    expect(await admin.service.get(ANA, 'acme')).toMatchObject({
      ok: true,
      value: { provider: 'none', secret_set: false, enforced: false, domains: [] },
    });
    expect(
      await admin.service.put(ANA, 'acme', {
        issuer: 'https://idp.example',
        client_id: 'x',
        join_role: 'viewer',
        mfa: 'amr',
      }),
    ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(admin.calls).toEqual([]);
  });

  it('REQ-736: the client secret is sealed bound to the org before it is stored', async () => {
    const { service, calls } = setup();
    const res = await service.put(ANA, 'acme', {
      issuer: 'https://idp.example',
      client_id: 'relay',
      client_secret: 's3cret',
      join_role: 'editor',
      mfa: 'amr',
    });
    expect(res.ok).toBe(true);
    expect(calls[0]).toEqual(['seal', 's3cret', ssoSecretAad('org_acme')]);
    expect(calls[1]).toEqual([
      'putSso',
      'usr_ana',
      'org_acme',
      {
        issuer: 'https://idp.example',
        clientId: 'relay',
        secret: { sealed: Buffer.from('sealed'), kekId: 'kek_1' },
        joinRole: 'editor',
        mfa: 'amr',
      },
    ]);
    expect(JSON.stringify(res)).not.toContain('s3cret');
  });

  it('REQ-736: a claimed domain shows the TXT record to publish', async () => {
    const { service } = setup();
    expect(await service.addDomain(ANA, 'acme', { domain: 'acme.example' })).toEqual({
      ok: true,
      value: {
        domain: 'acme.example',
        verified: false,
        verified_at: null,
        txt_name: '_relay-challenge.acme.example',
        txt_value: `relay-domain-verification=${CHALLENGE}`,
      },
    });
    expect(
      await setup({ write: 'taken' }).service.addDomain(ANA, 'acme', { domain: 'acme.example' }),
    ).toMatchObject({ ok: false, error: { code: 'domain_taken' } });
  });

  it('REQ-736: a domain is verified only when its TXT record holds the current challenge', async () => {
    const missing = setup({ domains: [unverified], dns: ['relay-domain-verification=old'] });
    expect(await missing.service.verifyDomain(ANA, 'acme', 'acme.example')).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(missing.lookups).toEqual(['_relay-challenge.acme.example']);
    expect(missing.calls).toEqual([]);

    const down = setup({ domains: [unverified], dns: 'unreadable' });
    const unread = await down.service.verifyDomain(ANA, 'acme', 'acme.example');
    expect(unread.ok ? null : unread.error.message).toMatch(/didn't answer/);

    const found = setup({
      domains: [unverified],
      dns: ['v=spf1 -all', `relay-domain-verification=${CHALLENGE}`],
    });
    const res = await found.service.verifyDomain(ANA, 'acme', 'acme.example');
    expect(res).toMatchObject({ ok: true, value: { domain: 'acme.example', verified: true } });
    expect(found.calls).toEqual([
      ['verifyDomain', 'usr_ana', 'org_acme', 'acme.example', CHALLENGE],
    ]);

    expect(
      await setup({
        domains: [unverified],
        dns: [`relay-domain-verification=${CHALLENGE}`],
        write: 'taken',
      }).service.verifyDomain(ANA, 'acme', 'acme.example'),
    ).toMatchObject({ ok: false, error: { code: 'domain_taken' } });
    expect(await setup().service.verifyDomain(ANA, 'acme', 'nope.example')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('REQ-736: enforcing without a provider or a verified domain says what is missing', async () => {
    expect(
      await setup({ write: 'not_configured' }).service.enforce(ANA, 'acme', { enforced: true }),
    ).toMatchObject({ ok: false, error: { message: 'Set up an SSO provider first' } });
    expect(
      await setup({ write: 'no_verified_domain' }).service.enforce(ANA, 'acme', { enforced: true }),
    ).toMatchObject({
      ok: false,
      error: { message: 'Verify at least one domain before enforcing SSO' },
    });
    expect(
      await setup({ write: 'no_break_glass' }).service.enforce(ANA, 'acme', { enforced: true }),
    ).toMatchObject({ ok: false, error: { code: 'invalid_request', message: /an owner needs/ } });
  });

  it('REQ-736: the read lists every owner with what they have for signing in, ready ones first', async () => {
    const owner = (email: string, ready: boolean): BreakGlassOwnerRow => ({
      userId: `usr_${email}`,
      email,
      displayName: null,
      hasPassword: true,
      hasTotp: ready,
      ready,
    });
    const read = await setup({
      owners: [owner('a@acme.example', false), owner('b@acme.example', true)],
    }).service.get(ANA, 'acme');
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.break_glass.map((o) => [o.email, o.ready, o.has_totp])).toEqual([
      ['b@acme.example', true, true],
      ['a@acme.example', false, false],
    ]);
  });
});

const pem = (): string =>
  generateKeyPairSync('rsa', { modulusLength: 2048 })
    .publicKey.export({ type: 'spki', format: 'pem' })
    .trim();

const SAML = {
  protocol: 'saml',
  entry_point: 'https://idp.example/sso',
  idp_issuer: 'http://www.okta.com/exk1',
  join_role: 'viewer',
  mfa: 'amr',
} as const;

describe('org SAML settings (REQ-737 part two)', () => {
  it('REQ-737: an owner stores a SAML IdP with its parsed keys, and nothing is sealed', async () => {
    const a = pem();
    const b = pem();
    const { service, calls } = setup();
    const res = await service.put(ANA, 'acme', { ...SAML, idp_certs: `junk before\n${a}\n\n${b}` });
    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      [
        'putSaml',
        'usr_ana',
        'org_acme',
        {
          entryPoint: 'https://idp.example/sso',
          idpIssuer: 'http://www.okta.com/exk1',
          idpCerts: `${a}\n${b}`,
          joinRole: 'viewer',
          mfa: 'amr',
        },
      ],
    ]);
  });

  it('REQ-737: keys that are missing, unparseable or more than four are refused', async () => {
    const broken = '-----BEGIN PUBLIC KEY-----\nnot base64\n-----END PUBLIC KEY-----';
    for (const idp_certs of ['no pem here', broken, [1, 2, 3, 4, 5].map(pem).join('\n')]) {
      const { service, calls } = setup();
      expect(await service.put(ANA, 'acme', { ...SAML, idp_certs })).toMatchObject({
        ok: false,
        error: { code: 'invalid_request' },
      });
      expect(calls).toEqual([]);
    }
  });

  it('REQ-737: without a public URL there is no SAML service provider to set up', async () => {
    const { service, calls } = setup({ publicUrl: null });
    expect(await service.get(ANA, 'acme')).toMatchObject({ ok: true, value: { saml_sp: null } });
    expect(await service.put(ANA, 'acme', { ...SAML, idp_certs: pem() })).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(calls).toEqual([]);
  });

  it('REQ-737: the settings show the IdP and the entity ID and ACS URL to give it', async () => {
    const certs = pem();
    const { service } = setup({
      row: {
        protocol: 'saml',
        issuer: null,
        clientId: null,
        saml: { entryPoint: SAML.entry_point, idpIssuer: SAML.idp_issuer, idpCerts: certs },
        joinRole: 'editor',
        mfa: 'idp',
        enforced: false,
        updatedAt: new Date(0),
      },
    });
    expect(await service.get(ANA, 'acme')).toEqual({
      ok: true,
      value: {
        provider: 'saml',
        issuer: null,
        client_id: null,
        secret_set: false,
        saml: { entry_point: SAML.entry_point, idp_issuer: SAML.idp_issuer, idp_certs: certs },
        saml_sp: {
          entity_id: 'https://relay.example/auth/sso/saml/org_acme',
          acs_url: 'https://relay.example/auth/sso/saml/acs',
        },
        join_role: 'editor',
        mfa: 'idp',
        enforced: false,
        break_glass: [],
        domains: [],
        updated_at: new Date(0).toISOString(),
      },
    });
  });
});
