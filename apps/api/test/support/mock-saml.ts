import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';

/**
 * A SAML identity provider for tests (REQ-737): reads the AuthnRequest a start redirect carries
 * and answers with a Response whose assertion it signs (RSA-SHA256, exclusive c14n). The key is
 * made per run, so no key is kept in the repo; the SP is given the public key as its IdP "cert".
 */
export interface MockSamlIdp {
  readonly issuer: string;
  readonly entryPoint: string;
  /** The IdP's public key, PEM; node-saml takes it where a certificate is usual. */
  readonly publicKey: string;
  /** What the start redirect asked for: the AuthnRequest's ID and the RelayState. */
  read(location: string): { readonly requestId: string; readonly relayState: string };
  /** The form body the browser posts to the ACS. */
  respond(location: string, account: SamlAccount): string;
}

export interface SamlAccount {
  readonly nameId: string;
  readonly email?: string | null;
  readonly name?: string;
  /** AuthnContextClassRef; PasswordProtectedTransport unless given. */
  readonly context?: string | undefined;
  readonly inResponseTo?: string | null;
  readonly audience?: string;
  readonly signWith?: string;
  readonly issuer?: string;
  /** Minutes the assertion stays valid; negative makes it expired. */
  readonly validMinutes?: number;
  readonly assertionId?: string;
  readonly groups?: readonly string[];
  /** SubjectConfirmationData Recipient; the ACS unless given. */
  readonly recipient?: string;
  readonly nameIdFormat?: string;
  /** Extra attributes, such as Entra's authnmethodsreferences. */
  readonly attributes?: Readonly<Record<string, readonly string[]>>;
  /** Minutes ago the IdP issued the assertion and authenticated the person; 0 unless given. */
  readonly issuedMinutesAgo?: number;
}

const PPT = 'urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport';

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function keyPair(): { readonly privateKey: string; readonly publicKey: string } {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

/** A key pair the IdP does not trust, for forged responses. */
export function strangerKey(): string {
  return keyPair().privateKey;
}

export function startMockSamlIdp(opts: {
  readonly spEntityId: string;
  readonly acsUrl: string;
  readonly issuer?: string;
}): MockSamlIdp {
  const keys = keyPair();
  const issuer = opts.issuer ?? 'https://idp.saml.test/metadata';
  const entryPoint = 'https://idp.saml.test/sso';

  function read(location: string) {
    const url = new URL(location);
    const raw = url.searchParams.get('SAMLRequest');
    if (raw === null) throw new Error('no SAMLRequest on the redirect');
    const xml = inflateRawSync(Buffer.from(raw, 'base64')).toString('utf8');
    const id = /\sID="([^"]+)"/.exec(xml)?.[1];
    if (id === undefined) throw new Error(`AuthnRequest without an ID: ${xml}`);
    return { requestId: id, relayState: url.searchParams.get('RelayState') ?? '' };
  }

  return {
    issuer,
    entryPoint,
    publicKey: keys.publicKey,
    read,
    respond(location, account) {
      const asked = read(location);
      const now = Date.now() - (account.issuedMinutesAgo ?? 0) * 60_000;
      const minutes = account.validMinutes ?? 5;
      const at = (ms: number) => new Date(ms).toISOString();
      const notBefore = at(now - 60_000);
      const notAfter = at(Date.now() + minutes * 60_000);
      const inResponseTo =
        account.inResponseTo === null ? '' : (account.inResponseTo ?? asked.requestId);
      const irt = inResponseTo === '' ? '' : ` InResponseTo="${esc(inResponseTo)}"`;
      const who = account.issuer ?? issuer;
      const assertionId = account.assertionId ?? `_a${randomUUID().replace(/-/g, '')}`;
      const attrs = [
        ...(account.email === null || account.email === undefined
          ? []
          : [['email', [account.email]] as const]),
        ...(account.name === undefined ? [] : [['displayName', [account.name]] as const]),
        ...(account.groups === undefined ? [] : [['groups', account.groups] as const]),
        ...Object.entries(account.attributes ?? {}),
      ]
        .map(
          ([name, values]) =>
            `<saml:Attribute Name="${name}">${values
              .map((v) => `<saml:AttributeValue>${esc(v)}</saml:AttributeValue>`)
              .join('')}</saml:Attribute>`,
        )
        .join('');
      const assertion =
        `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" Version="2.0" IssueInstant="${at(now)}">` +
        `<saml:Issuer>${esc(who)}</saml:Issuer>` +
        `<saml:Subject><saml:NameID Format="${esc(account.nameIdFormat ?? 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified')}">${esc(account.nameId)}</saml:NameID>` +
        `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${irt} NotOnOrAfter="${notAfter}" Recipient="${esc(account.recipient ?? opts.acsUrl)}"/></saml:SubjectConfirmation></saml:Subject>` +
        `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notAfter}"><saml:AudienceRestriction><saml:Audience>${esc(account.audience ?? opts.spEntityId)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
        `<saml:AuthnStatement AuthnInstant="${at(now)}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>${esc(account.context ?? PPT)}</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
        (attrs === '' ? '' : `<saml:AttributeStatement>${attrs}</saml:AttributeStatement>`) +
        `</saml:Assertion>`;
      const sig = new SignedXml({
        privateKey: account.signWith ?? keys.privateKey,
        canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
        signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
      });
      sig.addReference({
        xpath: "//*[local-name(.)='Assertion']",
        digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
        transforms: [
          'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
          'http://www.w3.org/2001/10/xml-exc-c14n#',
        ],
      });
      sig.computeSignature(assertion, {
        prefix: 'ds',
        location: { reference: "//*[local-name(.)='Issuer']", action: 'after' },
      });
      const response =
        `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r${randomUUID().replace(/-/g, '')}" Version="2.0" IssueInstant="${at(now)}" Destination="${esc(opts.acsUrl)}"${irt}>` +
        `<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${esc(who)}</saml:Issuer>` +
        `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
        sig.getSignedXml() +
        `</samlp:Response>`;
      return new URLSearchParams({
        SAMLResponse: Buffer.from(response, 'utf8').toString('base64'),
        RelayState: asked.relayState,
      }).toString();
    },
  };
}
