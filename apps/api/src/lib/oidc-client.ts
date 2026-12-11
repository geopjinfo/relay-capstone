import { createHmac } from 'node:crypto';
import * as oidc from 'openid-client';
import type { OidcFlow } from './oidc-flow.js';
import type { GroupRoles, OidcPreset } from './oidc-presets.js';

// The api's one adapter over openid-client (REQ-211 part two, D-289). Authorization code flow
// with PKCE (S256), state and nonce; openid-client checks the state, and the ID token's
// signature against the provider's JWKS, its issuer, audience, expiry and nonce, before this
// returns.

export interface OidcSettings {
  readonly issuer: URL;
  readonly clientId: string;
  readonly clientSecret: string;
  /** The api's own callback, exactly as registered at the provider. */
  readonly redirectUrl: URL;
  /** Plain http, allowed by the config only for a loopback issuer (a local or test provider). */
  readonly allowInsecure: boolean;
  readonly timeoutMs: number;
  /** `amr`: the ID token must show MFA; `idp`: the operator says the provider enforces it. */
  readonly mfa: 'amr' | 'idp';
  /**
   * Operator override for the max_age sent at start; otherwise the effective absolute session
   * lifetime. The callback's check never accepts more than the current lifetime either way.
   */
  readonly maxAgeSeconds?: number;
  /** The provider preset the issuer came from (REQ-472). */
  readonly preset?: OidcPreset;
  /** Google Workspace only: the ID token's `hd` must be this domain. */
  readonly hostedDomain?: string;
  /** Group names or ids to the workspace role they grant at sign-in, and the claim holding them. */
  readonly groupRoles?: GroupRoles;
  readonly groupsClaim?: string;
  /** Every request to the provider goes through this (an org's own provider: the SSRF guard). */
  readonly fetch?: oidc.CustomFetch;
}

/** The provider account a callback proved, from the verified ID token. */
export interface OidcAccount {
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | null;
  /** True only when the provider says so; an absent claim is unverified. */
  readonly emailVerified: boolean;
  readonly name: string | null;
  /** The ID token's `amr` shows more than one factor (RFC 8176); see amrProvesMfa. */
  readonly mfa: boolean;
  /** Google's `hd`: the Workspace domain the account belongs to, or null. */
  readonly hostedDomain: string | null;
  /** The configured groups claim's strings; empty when it is absent or not a list. */
  readonly groups: readonly string[];
  /** When the provider last authenticated the person (OIDC `auth_time`, SAML AuthnInstant), ms. */
  readonly authTimeMs: number;
}

// RFC 8176 method values by factor. `mfa` alone is the provider saying so.
const KNOWLEDGE = new Set(['pwd', 'pin', 'kba']);
const POSSESSION = new Set(['otp', 'hwk', 'swk', 'pop', 'sc', 'sms', 'tel']);
const INHERENCE = new Set(['fpt', 'face', 'iris', 'retina', 'vbm']);

/**
 * Whether an ID token's `amr` shows multi-factor sign-in (REQ-276, ASVS 5.0 6.8.4): `mfa`, or
 * methods from at least two of knowledge, possession and inherence. Anything else, an absent or
 * malformed claim included, is not.
 */
export function amrProvesMfa(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;
  const methods = amr.filter((m): m is string => typeof m === 'string');
  if (methods.includes('mfa')) return true;
  const factors = [KNOWLEDGE, POSSESSION, INHERENCE].filter((f) => methods.some((m) => f.has(m)));
  return factors.length >= 2;
}

export interface OidcProvider {
  /**
   * A fresh flow and the provider's authorization URL for it; `flow` supplies the flow's values
   * instead, for a caller that keeps them in a cookie of its own (REQ-722).
   */
  begin(
    absoluteSessionSeconds: number,
    flow?: OidcFlow,
  ): Promise<{ readonly url: URL; readonly flow: OidcFlow }>;
  /** Exchanges the callback's code and returns the account; throws OidcRejectedError. */
  finish(
    callbackQuery: string,
    flow: OidcFlow,
    absoluteSessionSeconds: number,
  ): Promise<OidcAccount>;
  /**
   * How old the provider's sign-in may be for this flow under a given session lifetime: the
   * strictest of the flow's max_age, the operator's max-age override when set, and the current
   * policy (REQ-436). Absent, the stricter of the flow's max_age and the lifetime applies.
   */
  freshnessSeconds?(flow: OidcFlow, absoluteSessionSeconds: number): number;
}

/** The provider's metadata or keys couldn't be fetched; a retry later may work. */
export class OidcUnavailableError extends Error {
  override readonly name = 'OidcUnavailableError';
}

/** The callback failed a check, or the provider refused the code. */
export class OidcRejectedError extends Error {
  override readonly name = 'OidcRejectedError';
}

const SCOPE = 'openid email profile';

// The signed ID token echoes this nonce, binding the requested age to the authorization flow.
function authorizationNonce(clientSecret: string, flow: OidcFlow): string {
  return createHmac('sha256', clientSecret)
    .update(`relay-oidc-nonce.${flow.nonceSeed}.${flow.state}.${String(flow.maxAgeSeconds)}`)
    .digest('base64url');
}

/**
 * A failure to reach the provider, not a refusal by it: a network error, a timeout, or a 5xx
 * from the token or keys endpoint. An OAuth error answer (`invalid_grant` and the like) is a
 * refusal, whatever its status.
 */
function providerUnreachable(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth += 1) {
    if (e instanceof oidc.ResponseBodyError || e instanceof oidc.AuthorizationResponseError) {
      return false;
    }
    if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
    // fetch reports a refused connection or a DNS failure as a TypeError.
    if (e instanceof TypeError && e.message === 'fetch failed') return true;
    if (e.cause instanceof Response && e.cause.status >= 500) return true;
  }
  return false;
}

export function createOidcProvider(s: OidcSettings): OidcProvider {
  // The override bounds the check but never loosens it past the current lifetime (REQ-436).
  const freshnessSeconds = (flow: OidcFlow, absoluteSessionSeconds: number) =>
    Math.min(
      flow.maxAgeSeconds,
      s.maxAgeSeconds ?? Number.POSITIVE_INFINITY,
      absoluteSessionSeconds,
    );
  // Discovered on first use, so the api starts while the provider is down; a failure is not
  // cached, so the next sign-in tries again.
  let configuration: Promise<oidc.Configuration> | null = null;
  const config = (): Promise<oidc.Configuration> => {
    configuration ??= oidc
      .discovery(s.issuer, s.clientId, s.clientSecret, undefined, {
        timeout: Math.ceil(s.timeoutMs / 1_000),
        ...(s.fetch === undefined ? {} : { [oidc.customFetch]: s.fetch }),
        // The ID token's signature is checked against the provider's JWKS even though it comes
        // straight from the token endpoint, which OIDC Core would let TLS alone vouch for.
        execute: s.allowInsecure
          ? // eslint-disable-next-line @typescript-eslint/no-deprecated -- marked deprecated only as a warning; the config allows it for a loopback issuer, never a remote one.
            [oidc.enableNonRepudiationChecks, oidc.allowInsecureRequests]
          : [oidc.enableNonRepudiationChecks],
      })
      .catch((err: unknown) => {
        configuration = null;
        throw new OidcUnavailableError('OIDC discovery failed', { cause: err });
      });
    return configuration;
  };

  return {
    async begin(absoluteSessionSeconds, given) {
      const cfg = await config();
      const flow: OidcFlow = given ?? {
        state: oidc.randomState(),
        nonceSeed: oidc.randomNonce(),
        codeVerifier: oidc.randomPKCECodeVerifier(),
        maxAgeSeconds: s.maxAgeSeconds ?? absoluteSessionSeconds,
      };
      const url = oidc.buildAuthorizationUrl(cfg, {
        redirect_uri: s.redirectUrl.href,
        // Okta sends groups only when asked for the scope; Entra ID's come from the app's own
        // token configuration, so it needs no scope.
        scope: s.preset === 'okta' && s.groupRoles !== undefined ? `${SCOPE} groups` : SCOPE,
        response_type: 'code',
        code_challenge: await oidc.calculatePKCECodeChallenge(flow.codeVerifier),
        code_challenge_method: 'S256',
        state: flow.state,
        nonce: authorizationNonce(s.clientSecret, flow),
        // The provider must have seen the person within this long, or ask again (ASVS 7.6.1).
        max_age: String(flow.maxAgeSeconds),
      });
      return { url, flow };
    },

    freshnessSeconds,

    async finish(callbackQuery, flow, absoluteSessionSeconds) {
      const cfg = await config();
      // The configured callback plus the query the provider sent; the Host header is never
      // trusted to say where the api lives.
      const current = new URL(s.redirectUrl.href);
      current.search = callbackQuery;
      let claims: oidc.IDToken | undefined;
      try {
        const tokens = await oidc.authorizationCodeGrant(cfg, current, {
          pkceCodeVerifier: flow.codeVerifier,
          expectedState: flow.state,
          expectedNonce: authorizationNonce(s.clientSecret, flow),
          idTokenExpected: true,
          // Requires auth_time in the ID token, no older than max_age.
          maxAge: freshnessSeconds(flow, absoluteSessionSeconds),
        });
        claims = tokens.claims();
      } catch (err) {
        if (providerUnreachable(err)) {
          throw new OidcUnavailableError('OIDC provider unreachable', { cause: err });
        }
        throw new OidcRejectedError('OIDC callback refused', { cause: err });
      }
      if (claims === undefined) throw new OidcRejectedError('no ID token');
      // The maxAge check above already requires it; this keeps the type honest.
      if (typeof claims.auth_time !== 'number') throw new OidcRejectedError('no auth_time');
      const email = typeof claims['email'] === 'string' ? claims['email'] : null;
      const name = typeof claims['name'] === 'string' ? claims['name'] : null;
      return {
        issuer: claims.iss,
        subject: claims.sub,
        email,
        emailVerified: claims['email_verified'] === true,
        name,
        mfa: amrProvesMfa(claims['amr']),
        hostedDomain: typeof claims['hd'] === 'string' ? claims['hd'].toLowerCase() : null,
        groups: stringsOf(s.groupsClaim === undefined ? undefined : claims[s.groupsClaim]),
        authTimeMs: claims.auth_time * 1_000,
      };
    },
  };
}

/** A claim's string members, at most 1,000, or none when it isn't a list. */
function stringsOf(claim: unknown): readonly string[] {
  if (!Array.isArray(claim)) return [];
  return claim.filter((g): g is string => typeof g === 'string').slice(0, 1_000);
}
