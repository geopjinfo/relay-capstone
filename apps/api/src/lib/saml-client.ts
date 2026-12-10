import { randomBytes } from 'node:crypto';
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

// The api's one adapter over node-saml (REQ-737, D-2216). SP-initiated Web SSO only: an
// AuthnRequest by HTTP-Redirect, the IdP's Response by HTTP-POST to the ACS. node-saml checks
// the assertion's signature against the configured IdP key, the issuer, the audience, the
// recipient and the time window before this reads anything from it. It looks like an OIDC
// provider to the sign-in service, so linking, TOTP and enforcement rules stay in one place.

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
  /** Attribute names; the email falls back to node-saml's `email`/`mail` aliases. */
  readonly emailAttribute?: string;
  readonly nameAttribute?: string;
}

/** Remembers each assertion until it expires, so a captured Response can't be posted twice. */
export interface SamlReplayGuard {
  /** True the first time the key is seen; false when it was seen before. */
  firstUse(key: string, expiresAtMs: number): Promise<boolean>;
}

const SKEW_MS = 60_000;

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

    async finish(body, flow) {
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
      try {
        ({ profile } = await saml(
          flow,
          flowCache(samlRequestId(flow), replay),
        ).validatePostResponseAsync({ SAMLResponse: response }));
      } catch (err) {
        throw new OidcRejectedError('SAML response refused', { cause: err });
      }
      if (profile === null) throw new OidcRejectedError('SAML response carried no assertion');
      const subject = profile.nameID;
      if (typeof subject !== 'string' || subject === '') {
        throw new OidcRejectedError('SAML assertion has no NameID');
      }
      const statement = authnStatement(profile);
      // As OIDC's max_age: the IdP's sign-in must be no older than the session it opens.
      if (
        statement.instantMs === null ||
        now() - statement.instantMs > flow.maxAgeSeconds * 1_000 + SKEW_MS
      ) {
        throw new OidcRejectedError('SAML authentication is missing its instant or too old');
      }
      const email =
        attribute(profile, s.emailAttribute)[0] ??
        (typeof profile.email === 'string' ? profile.email : null);
      return {
        issuer: s.idpIssuer,
        subject,
        email,
        // The operator configured this IdP for the install; its signed assertion is its word.
        emailVerified: email !== null,
        name: attribute(profile, s.nameAttribute)[0] ?? null,
        mfa:
          s.mfa === 'idp' ||
          (statement.context !== null && s.mfaContexts.includes(statement.context)),
        hostedDomain: null,
        groups: [],
      } satisfies OidcAccount;
    },
  };
}
