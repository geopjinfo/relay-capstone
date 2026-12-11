import { createPublicKey, randomBytes, X509Certificate } from 'node:crypto';
import {
  SAML,
  ValidateInResponseTo,
  generateServiceProviderMetadata,
  type CacheProvider,
  type Profile,
} from '@node-saml/node-saml';
import {
  OidcRejectedError,
  OidcUnavailableError,
  type OidcAccount,
  type OidcProvider,
} from './oidc-client.js';
import type { OidcFlow } from './oidc-flow.js';

// The api's one adapter over node-saml (REQ-737, D-2218). SP-initiated Web SSO only: an
// AuthnRequest by HTTP-Redirect, the IdP's Response by HTTP-POST to the ACS. node-saml checks
// the assertion's signature against the configured IdP key, the issuer, the audience and the
// time window; node-saml 5 only warns about the recipient, so this checks it on the verified
// assertion. It looks like an OIDC provider to the sign-in service, so linking, TOTP and
// enforcement rules stay in one place.

/**
 * AuthnContextClassRef values that mean more than one factor, from the SAML 2.0 classes, REFEDS
 * and Entra ID; an operator whose IdP says MFA another way lists its own.
 */
export const DEFAULT_SAML_MFA_CONTEXTS: readonly string[] = [
  'https://refeds.org/profile/mfa',
  'http://schemas.microsoft.com/claims/multipleauthn',
  'urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract',
  'urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorUnregistered',
  'urn:oasis:names:tc:SAML:2.0:ac:classes:TimeSyncToken',
];
/** Where an org's SAML IdP sends people back (REQ-737 part two); the org comes from the cookie. */
export const ORG_SAML_ACS_PATH = '/auth/sso/saml/acs';

/** Relay as a SAML service provider for one org: each org's IdP knows Relay by its own entity. */
export interface OrgSamlSp {
  readonly entityId: string;
  readonly acsUrl: URL;
}

export function orgSamlSp(publicUrl: string, orgId: string): OrgSamlSp {
  return {
    entityId: `${publicUrl}/auth/sso/saml/${encodeURIComponent(orgId)}`,
    acsUrl: new URL(`${publicUrl}${ORG_SAML_ACS_PATH}`),
  };
}

const PEM_BLOCK = /-----BEGIN (CERTIFICATE|PUBLIC KEY)-----[\s\S]+?-----END \1-----/g;

/** Each PEM certificate or public key in the value; empty when there is none or one won't parse. */
export function samlCerts(raw: string): string[] {
  const blocks = [...raw.matchAll(PEM_BLOCK)].map((m) => m[0]);
  try {
    for (const block of blocks) {
      if (block.includes('CERTIFICATE')) new X509Certificate(block);
      else createPublicKey(block);
    }
  } catch {
    return [];
  }
  return blocks;
}

export interface SamlSettings {
  /** The IdP's SSO URL for the HTTP-Redirect binding. */
  readonly entryPoint: URL;
  /** The IdP's entity id; an assertion from any other issuer is refused. */
  readonly idpIssuer: string;
  /** The IdP's signing certificates (or public keys), PEM; more than one during a rollover. */
  readonly idpCerts: readonly string[];
  /** Relay's entity id, as registered at the IdP, and the audience the assertion must name. */
  readonly spEntityId: string;
  readonly acsUrl: URL;
  /** `context`: the AuthnContextClassRef must be one of mfaContexts; `idp`: the IdP enforces MFA. */
  readonly mfa: 'context' | 'idp';
  readonly mfaContexts: readonly string[];
  /**
   * Attribute names. Set, only that attribute is read; unset, the email is node-saml's
   * `email`/`mail` alias. The IdP must not let people edit it: it links accounts (D-2218).
   */
  readonly emailAttribute?: string;
  readonly nameAttribute?: string;
  /**
   * The issuer accounts are linked under; `idpIssuer` unless set. An org's IdP sets its own
   * (REQ-737 part two): the org owner supplies both the entity ID and the keys, so the entity ID
   * proves nothing and must not reach identities another IdP linked.
   */
  readonly identityIssuer?: string;
}

/** Remembers each assertion until it expires, so a captured Response can't be posted twice. */
export interface SamlReplayGuard {
  /** True the first time the key is seen; false when it was seen before. */
  firstUse(key: string, expiresAtMs: number): Promise<boolean>;
}

const SKEW_MS = 60_000;
// An assertion is posted seconds after the IdP issues it. Capping its life at an hour, whatever
// NotOnOrAfter the IdP signed, keeps it well inside the day the replay table remembers it.
const MAX_ASSERTION_AGE_MS = 3_600_000;
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const TRANSIENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient';
// Entra ID says MFA here rather than in the AuthnContextClassRef.
const AUTHN_METHODS = 'http://schemas.microsoft.com/claims/authnmethodsreferences';

/** The AuthnRequest's ID: an xsd:ID must not start with a digit or a dash, so it gets a `_`. */
export const samlRequestId = (flow: OidcFlow): string => `_${flow.nonceSeed}`;

const random = (): string => randomBytes(32).toString('base64url');

function text(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && v !== null && '_' in v && typeof v._ === 'string') return v._;
  return null;
}

function first(v: unknown): unknown {
  if (!Array.isArray(v)) return undefined;
  const items: readonly unknown[] = v;
  return items[0];
}

function field(v: unknown, key: string): unknown {
  if (typeof v !== 'object' || v === null || !Object.hasOwn(v, key)) return undefined;
  const value: unknown = Reflect.get(v, key);
  return value;
}

/** The verified assertion's AuthnStatement: its class ref and when the person authenticated. */
export function authnStatement(profile: Pick<Profile, 'getAssertion'>): {
  readonly context: string | null;
  readonly instantMs: number | null;
} {
  const assertion = profile.getAssertion?.();
  const statement = first(field(field(assertion, 'Assertion'), 'AuthnStatement'));
  const context = text(
    first(field(first(field(statement, 'AuthnContext')), 'AuthnContextClassRef')),
  );
  const instant = field(field(statement, '$'), 'AuthnInstant');
  const ms = typeof instant === 'string' ? Date.parse(instant) : Number.NaN;
  return { context, instantMs: Number.isNaN(ms) ? null : ms };
}

/** The verified assertion's bearer SubjectConfirmationData Recipients. */
export function bearerRecipients(profile: Pick<Profile, 'getAssertion'>): readonly string[] {
  const subject = first(field(field(profile.getAssertion?.(), 'Assertion'), 'Subject'));
  const confirmations = field(subject, 'SubjectConfirmation');
  const list: readonly unknown[] = Array.isArray(confirmations) ? confirmations : [];
  return list.flatMap((c) => {
    if (field(field(c, '$'), 'Method') !== BEARER) return [];
    const recipient = field(field(first(field(c, 'SubjectConfirmationData')), '$'), 'Recipient');
    return typeof recipient === 'string' ? [recipient] : [];
  });
}

function attribute(profile: Profile, name: string | undefined): readonly string[] {
  if (name === undefined) return [];
  const v = field(profile.attributes, name);
  const values: readonly unknown[] = Array.isArray(v) ? (v satisfies unknown[]) : [v];
  return values.flatMap((x) => {
    const t = text(x);
    return t === null ? [] : [t];
  });
}

/**
 * A one-entry cache: node-saml finds the request this browser started and nothing else. It
 * isn't emptied on use, since node-saml reads the ID again for the subject's InResponseTo; the
 * cache lives for one post, the cookie is cleared after it, and replays are refused by assertion.
 */
function flowCache(requestId: string | null, replay: SamlReplayGuard | null): CacheProvider {
  let pending = requestId;
  const createdAt = new Date().toISOString();
  const find = (key: string): Promise<string | null> =>
    Promise.resolve(key === pending ? createdAt : null);
  return {
    saveAsync: (key, value) => {
      pending = key;
      return Promise.resolve({ value, createdAt: Date.now() });
    },
    getAsync: find,
    removeAsync: (key) => (key === null ? Promise.resolve(null) : find(key)),
    consumeAsync: find,
    saveIfAbsentAsync: (key, _value, expiresAtMs) =>
      replay === null ? Promise.resolve(false) : replay.firstUse(key, expiresAtMs),
  };
}

/** The replay guard, remembering whether it failed, so an outage isn't reported as a refusal. */
function watched(replay: SamlReplayGuard): SamlReplayGuard & { failed(): unknown } {
  let failure: unknown = null;
  return {
    failed: () => failure,
    firstUse: async (key, expiresAtMs) => {
      try {
        return await replay.firstUse(key, expiresAtMs);
      } catch (err) {
        failure = err;
        throw err;
      }
    },
  };
}

export function createSamlProvider(
  s: SamlSettings,
  replay: SamlReplayGuard,
  now: () => number = Date.now,
): OidcProvider & { metadata(): string } {
  const saml = (flow: OidcFlow | null, cache: CacheProvider): SAML =>
    new SAML({
      callbackUrl: s.acsUrl.href,
      entryPoint: s.entryPoint.href,
      issuer: s.spEntityId,
      audience: s.spEntityId,
      idpIssuer: s.idpIssuer,
      idpCert: [...s.idpCerts],
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: false,
      validateInResponseTo: ValidateInResponseTo.always,
      rejectReplayedAssertions: true,
      acceptedClockSkewMs: SKEW_MS,
      maxAssertionAgeMs: MAX_ASSERTION_AGE_MS,
      cacheProvider: cache,
      identifierFormat: null,
      disableRequestedAuthnContext: true,
      generateUniqueId: () => (flow === null ? `_${random()}` : samlRequestId(flow)),
    });

  return {
    metadata: () =>
      generateServiceProviderMetadata({
        issuer: s.spEntityId,
        callbackUrl: s.acsUrl.href,
        identifierFormat: null,
        wantAssertionsSigned: true,
      }),

    async begin(absoluteSessionSeconds) {
      const flow: OidcFlow = {
        state: random(),
        nonceSeed: random(),
        codeVerifier: random(),
        maxAgeSeconds: absoluteSessionSeconds,
      };
      try {
        const href = await saml(flow, flowCache(null, null)).getAuthorizeUrlAsync(
          flow.state,
          undefined,
          {},
        );
        return { url: new URL(href), flow };
      } catch (err) {
        throw new OidcUnavailableError('SAML request could not be built', { cause: err });
      }
    },

    async finish(body, flow, absoluteSessionSeconds) {
      const form = new URLSearchParams(body);
      const responses = form.getAll('SAMLResponse');
      const response = responses.length === 1 ? responses[0] : undefined;
      if (response === undefined || response === '') {
        throw new OidcRejectedError('SAML post without one SAMLResponse');
      }
      // The IdP echoes RelayState; it must be this browser's flow, like OIDC's state.
      const relayState = form.getAll('RelayState');
      if (relayState.length !== 1 || relayState[0] !== flow.state) {
        throw new OidcRejectedError('SAML RelayState does not match the flow');
      }
      let profile: Profile | null;
      const guard = watched(replay);
      try {
        ({ profile } = await saml(
          flow,
          flowCache(samlRequestId(flow), guard),
        ).validatePostResponseAsync({ SAMLResponse: response }));
      } catch (err) {
        if (guard.failed() !== null) {
          throw new OidcUnavailableError('SAML replay check failed', { cause: guard.failed() });
        }
        throw new OidcRejectedError('SAML response refused', { cause: err });
      }
      if (profile === null) throw new OidcRejectedError('SAML response carried no assertion');
      const subject = profile.nameID;
      if (typeof subject !== 'string' || subject === '') {
        throw new OidcRejectedError('SAML assertion has no NameID');
      }
      // A transient NameID changes every sign-in, so the account it linked could never return.
      if (profile.nameIDFormat === TRANSIENT) {
        throw new OidcRejectedError('SAML NameID is transient; the IdP must send a stable one');
      }
      // Meant for this ACS: an assertion another service provider received can't be replayed here.
      const recipients = bearerRecipients(profile);
      if (recipients.length === 0 || recipients.some((r) => r !== s.acsUrl.href)) {
        throw new OidcRejectedError('SAML assertion is not addressed to this ACS');
      }
      const statement = authnStatement(profile);
      // As OIDC's max_age: the IdP's sign-in must be no older than the session it opens. The
      // cookie's value can only shorten that, since the cookie isn't signed.
      const maxAgeSeconds = Math.min(flow.maxAgeSeconds, absoluteSessionSeconds);
      if (
        statement.instantMs === null ||
        now() - statement.instantMs > maxAgeSeconds * 1_000 + SKEW_MS
      ) {
        throw new OidcRejectedError('SAML authentication is missing its instant or too old');
      }
      const email =
        s.emailAttribute === undefined
          ? typeof profile.email === 'string'
            ? profile.email
            : null
          : (attribute(profile, s.emailAttribute)[0] ?? null);
      const methods = [
        ...(statement.context === null ? [] : [statement.context]),
        ...attribute(profile, AUTHN_METHODS),
      ];
      return {
        issuer: s.identityIssuer ?? s.idpIssuer,
        subject,
        email,
        // The operator configured this IdP for the install; its signed assertion is its word.
        emailVerified: email !== null,
        name: attribute(profile, s.nameAttribute)[0] ?? null,
        mfa: s.mfa === 'idp' || methods.some((m) => s.mfaContexts.includes(m)),
        hostedDomain: null,
        groups: [],
        authTimeMs: statement.instantMs,
      } satisfies OidcAccount;
    },
  };
}
