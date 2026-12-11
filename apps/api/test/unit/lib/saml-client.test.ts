import { describe, expect, it } from 'vitest';
import { OidcUnavailableError } from '../../../src/lib/oidc-client.js';
import { createSamlProvider, type SamlSettings } from '../../../src/lib/saml-client.js';
import { startMockSamlIdp } from '../../support/mock-saml.js';

const ACS = 'https://relay.test/auth/saml/acs';
const SP = 'https://relay.test/auth/saml/metadata';
const MFA = 'https://refeds.org/profile/mfa';

function setup(overrides: Partial<SamlSettings> = {}, nowOffsetMs = 0) {
  const idp = startMockSamlIdp({ spEntityId: SP, acsUrl: ACS });
  const seen = new Set<string>();
  const provider = createSamlProvider(
    {
      entryPoint: new URL(idp.entryPoint),
      idpIssuer: idp.issuer,
      idpCerts: [idp.publicKey],
      spEntityId: SP,
      acsUrl: new URL(ACS),
      mfa: 'context',
      mfaContexts: [MFA],
      emailAttribute: 'email',
      ...overrides,
    },
    {
      firstUse: (key) => {
        const first = !seen.has(key);
        seen.add(key);
        return Promise.resolve(first);
      },
    },
    () => Date.now() + nowOffsetMs,
  );
  return { idp, provider };
}

describe('SAML adapter (REQ-737)', () => {
  it('REQ-737: the account carries the NameID, the email attribute and whether the context is MFA', async () => {
    const { idp, provider } = setup();
    const a = await provider.begin(3_600);
    const account = await provider.finish(
      idp.respond(a.url.href, { nameId: 'n-1', email: 'Pat@Example.com', context: MFA }),
      a.flow,
      3_600,
    );
    const { authTimeMs, ...rest } = account;
    expect(rest).toEqual({
      issuer: idp.issuer,
      subject: 'n-1',
      email: 'Pat@Example.com',
      emailVerified: true,
      name: null,
      mfa: true,
      hostedDomain: null,
      groups: [],
    });
    // The AuthnInstant the IdP just signed (REQ-436's callback re-check reads it).
    expect(Math.abs(Date.now() - authTimeMs)).toBeLessThan(60_000);
    const b = await provider.begin(3_600);
    const oneFactor = await provider.finish(
      idp.respond(b.url.href, { nameId: 'n-1', email: null }),
      b.flow,
      3_600,
    );
    expect(oneFactor).toMatchObject({ mfa: false, email: null, emailVerified: false });
  });

  it('REQ-737: with mfa idp any context counts; a sign-in older than the session allows is refused', async () => {
    const trusted = setup({ mfa: 'idp' });
    const a = await trusted.provider.begin(3_600);
    expect(
      await trusted.provider.finish(
        trusted.idp.respond(a.url.href, { nameId: 'n' }),
        a.flow,
        3_600,
      ),
    ).toMatchObject({ mfa: true });
    // The IdP's AuthnInstant is now; seen two hours later against a one-hour session, it's stale.
    const late = setup({}, 2 * 3_600_000);
    const b = await late.provider.begin(3_600);
    await expect(
      late.provider.finish(
        late.idp.respond(b.url.href, { nameId: 'n', context: MFA, validMinutes: 180 }),
        b.flow,
        3_600,
      ),
    ).rejects.toThrow('SAML authentication is missing its instant or too old');
  });

  it('REQ-737: a post without exactly one SAMLResponse, or with another flow, is refused', async () => {
    const { idp, provider } = setup();
    const a = await provider.begin(3_600);
    const b = await provider.begin(3_600);
    const body = idp.respond(a.url.href, { nameId: 'n', context: MFA });
    await expect(provider.finish(`${body}&${body}`, a.flow, 3_600)).rejects.toThrow(
      'SAML post without one SAMLResponse',
    );
    await expect(provider.finish(body, b.flow, 3_600)).rejects.toThrow(
      'SAML RelayState does not match the flow',
    );
    expect(provider.metadata()).toContain(`entityID="${SP}"`);
  });

  it('REQ-737: Entra MFA in authnmethodsreferences counts; a cookie cannot stretch the sign-in age', async () => {
    const { idp, provider } = setup({
      mfaContexts: ['http://schemas.microsoft.com/claims/multipleauthn'],
    });
    const a = await provider.begin(3_600);
    expect(
      await provider.finish(
        idp.respond(a.url.href, {
          nameId: 'n',
          attributes: {
            'http://schemas.microsoft.com/claims/authnmethodsreferences': [
              'http://schemas.microsoft.com/ws/2008/06/identity/authenticationmethod/password',
              'http://schemas.microsoft.com/claims/multipleauthn',
            ],
          },
        }),
        a.flow,
        3_600,
      ),
    ).toMatchObject({ mfa: true });
    const late = setup({}, 2 * 3_600_000);
    const b = await late.provider.begin(3_600);
    await expect(
      late.provider.finish(
        late.idp.respond(b.url.href, { nameId: 'n', context: MFA, validMinutes: 180 }),
        { ...b.flow, maxAgeSeconds: 9_999_999 },
        3_600,
      ),
    ).rejects.toThrow('SAML authentication is missing its instant or too old');
  });

  it('REQ-737: with an email attribute named, only that attribute is read', async () => {
    const { idp, provider } = setup({ emailAttribute: 'workEmail' });
    const a = await provider.begin(3_600);
    expect(
      await provider.finish(
        idp.respond(a.url.href, { nameId: 'n', context: MFA, email: 'self@example.com' }),
        a.flow,
        3_600,
      ),
    ).toMatchObject({ email: null, emailVerified: false });
  });

  it('REQ-737: a replay store outage is unavailable, not a refusal', async () => {
    const idp = startMockSamlIdp({ spEntityId: SP, acsUrl: ACS });
    const provider = createSamlProvider(
      {
        entryPoint: new URL(idp.entryPoint),
        idpIssuer: idp.issuer,
        idpCerts: [idp.publicKey],
        spEntityId: SP,
        acsUrl: new URL(ACS),
        mfa: 'context',
        mfaContexts: [MFA],
      },
      { firstUse: () => Promise.reject(new Error('connection terminated')) },
    );
    const a = await provider.begin(3_600);
    await expect(
      provider.finish(idp.respond(a.url.href, { nameId: 'n', context: MFA }), a.flow, 3_600),
    ).rejects.toThrow(OidcUnavailableError);
  });

  it('REQ-737: an assertion issued over an hour ago is refused, whatever NotOnOrAfter it carries', async () => {
    const { idp, provider } = setup();
    const a = await provider.begin(3 * 3_600);
    await expect(
      provider.finish(
        idp.respond(a.url.href, { nameId: 'n', context: MFA, issuedMinutesAgo: 90 }),
        a.flow,
        3 * 3_600,
      ),
    ).rejects.toThrow('SAML response refused');
    const b = await provider.begin(3 * 3_600);
    expect(
      await provider.finish(
        idp.respond(b.url.href, { nameId: 'n', context: MFA, issuedMinutesAgo: 30 }),
        b.flow,
        3 * 3_600,
      ),
    ).toMatchObject({ subject: 'n' });
  });
});
