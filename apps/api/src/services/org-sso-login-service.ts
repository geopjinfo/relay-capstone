import type {
  AuditRepository,
  OrgSsoSecret,
  OrgSsoSignInRepository,
  SsoMfa,
  SsoProtocol,
  SessionRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import {
  OidcRejectedError,
  OidcUnavailableError,
  type OidcAccount,
  type OidcProvider,
} from '../lib/oidc-client.js';
import type { OidcFlow } from '../lib/oidc-flow.js';
import type { OrgProviderFactory, OrgSamlProviderFactory } from '../lib/org-sso-providers.js';
import {
  createAuthSampler,
  createRefusalWriter,
  DEFAULT_AUTH_SAMPLER,
  NO_TRAIL,
  recordSignIn,
  type AuthSampler,
  type AuthTrail,
  type InFlight,
} from './auth-audit.js';
import { openSession, type SessionLifetimes, type SignedIn } from './login-service.js';
import { signInOlderThanPolicy, SIGN_IN_TOO_OLD } from './oidc-login-service.js';
import { ssoSecretAad } from './org-sso-service.js';

/**
 * Why a sign-in through an org's provider didn't finish; the console shows one line for each.
 *  - `not_configured`: no org has verified the email's domain with a provider (or single mode).
 *  - `unavailable`: the secret couldn't be opened or the provider couldn't be reached.
 *  - `failed`: no flow cookie, a check failed, or the provider refused the code.
 *  - `no_account`: the account proved itself but can't be signed in here (see `detail`).
 *  - `mfa_required`: the ID token shows no second factor.
 *  - `totp_enrolment_required`: an org owner or admin without Relay TOTP, under the TOTP policy.
 */
export type OrgSsoFailureReason =
  | 'not_configured'
  | 'unavailable'
  | 'failed'
  | 'no_account'
  | 'mfa_required'
  | 'totp_enrolment_required';

export type OrgSsoOutcome =
  | {
      readonly ok: true;
      readonly signedIn: SignedIn;
      readonly orgId: string;
      readonly linked: boolean;
      readonly joined: boolean;
      readonly created: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: OrgSsoFailureReason;
      readonly detail: string;
      readonly userId?: string;
    };

export interface OrgSsoLoginService {
  start(email: string): Promise<
    | {
        readonly ok: true;
        readonly url: URL;
        readonly orgId: string;
        readonly flow: OidcFlow;
        /** The callback the provider answers on, so the flow goes in the matching cookie. */
        readonly protocol: SsoProtocol;
      }
    | { readonly ok: false; readonly reason: OrgSsoFailureReason; readonly detail: string }
  >;
  finish(attempt: {
    /** The OIDC callback's query, or the SAML ACS's form body. */
    readonly callbackQuery: string;
    /** Which callback it came to: a flow started for the other protocol is refused. */
    readonly protocol: SsoProtocol;
    readonly started: { readonly orgId: string; readonly flow: OidcFlow } | null;
    readonly userAgent: string | null;
    readonly trail?: AuthTrail;
  }): Promise<OrgSsoOutcome>;
}

export interface SsoSecretOpener {
  open(value: OrgSsoSecret, aad: string): Buffer;
}

const refuse = (reason: OrgSsoFailureReason, detail: string, userId?: string): OrgSsoOutcome => ({
  ok: false,
  reason,
  detail,
  ...(userId === undefined ? {} : { userId }),
});

const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/** A refusal after a write: thrown so the unit of work rolls the write back. */
class Refused extends Error {
  override readonly name = 'Refused';
  constructor(readonly outcome: OrgSsoOutcome) {
    super('refused');
  }
}

function describe(err: Error): string {
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

/**
 * Sign-in through an org's own OIDC provider (REQ-736 part two, D-2214) or SAML IdP (REQ-737
 * part two, D-2219), multi mode only. The
 * email's domain picks the org; the provider must then vouch for a verified email in a domain
 * that org has verified, and show a second factor. Someone signing in is found by the provider
 * account, else by that email, else created; anyone not yet in the org joins it as a member.
 * As with install-wide OIDC (D-289), a user with a local password is never linked by email: the
 * provider would then stand in for the password and Relay two-step.
 */
export function createOrgSsoLoginService(deps: {
  readonly multi: () => boolean;
  readonly lookup: Pick<OrgSsoSignInRepository, 'orgForDomain' | 'provider'>;
  readonly opener: SsoSecretOpener;
  readonly providers: OrgProviderFactory;
  /** Orgs' SAML IdPs (REQ-737 part two); without it a SAML org can't sign in here. */
  readonly samlProviders?: OrgSamlProviderFactory;
  readonly uow: UnitOfWork<{
    readonly users: Pick<
      UserRepository,
      'findByIdentity' | 'findByEmail' | 'hasTotp' | 'linkIdentity'
    >;
    readonly sso: Pick<OrgSsoSignInRepository, 'join' | 'createUser'>;
    readonly sessions: Pick<SessionRepository, 'create'>;
    readonly audit: Pick<AuditRepository, 'append'>;
  }>;
  readonly lifetimesFor: () => Promise<SessionLifetimes>;
  /** The install's TOTP rule for owners and admins (REQ-276), applied to the org's managers. */
  readonly requireTotpForAdmins?: () => Promise<boolean>;
  readonly newUserId: () => string;
  readonly now?: () => number;
  readonly sampler?: AuthSampler;
  readonly inFlight?: InFlight;
  readonly log?: { warn(obj: object, msg: string): void };
}): OrgSsoLoginService {
  const now = deps.now ?? Date.now;
  const write = createRefusalWriter({
    uow: deps.uow,
    sampler: deps.sampler ?? createAuthSampler(DEFAULT_AUTH_SAMPLER),
    inFlight: deps.inFlight,
    log: deps.log,
  });

  /** The org's provider with its secret opened, or why there isn't one. */
  async function providerOf(orgId: string): Promise<
    | {
        readonly ok: true;
        readonly provider: OidcProvider;
        readonly protocol: SsoProtocol;
        readonly mfa: SsoMfa;
        readonly enforced: boolean;
      }
    | { readonly ok: false; readonly reason: OrgSsoFailureReason; readonly detail: string }
  > {
    const row = await deps.lookup.provider(orgId);
    if (row === null) return { ok: false, reason: 'not_configured', detail: 'org has no provider' };
    if (row.protocol === 'saml') {
      if (deps.samlProviders === undefined) {
        return { ok: false, reason: 'not_configured', detail: 'SAML sign-in is not wired' };
      }
      return {
        ok: true,
        protocol: 'saml',
        mfa: row.mfa,
        enforced: row.enforced,
        provider: deps.samlProviders(orgId, { ...row.saml, mfa: row.mfa }),
      };
    }
    let secret: string;
    try {
      secret = deps.opener.open(row.secret, ssoSecretAad(orgId)).toString('utf8');
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'secret did not open';
      return { ok: false, reason: 'unavailable', detail: `client secret: ${detail}` };
    }
    return {
      ok: true,
      protocol: 'oidc',
      mfa: row.mfa,
      enforced: row.enforced,
      provider: deps.providers({
        issuer: row.issuer,
        clientId: row.clientId,
        clientSecret: secret,
      }),
    };
  }

  return {
    async start(email) {
      if (!deps.multi()) return { ok: false, reason: 'not_configured', detail: 'single mode' };
      const orgId = await deps.lookup.orgForDomain(domainOf(email));
      if (orgId === null) {
        return { ok: false, reason: 'not_configured', detail: 'no org SSO for the domain' };
      }
      const found = await providerOf(orgId);
      if (!found.ok) return found;
      const lifetimes = await deps.lifetimesFor();
      try {
        const { url, flow } = await found.provider.begin(lifetimes.absoluteSeconds);
        return { ok: true, url, orgId, flow, protocol: found.protocol };
      } catch (err) {
        if (err instanceof OidcUnavailableError) {
          return { ok: false, reason: 'unavailable', detail: describe(err) };
        }
        throw err;
      }
    },

    async finish(attempt) {
      const outcome = await finish(attempt);
      if (!outcome.ok && outcome.reason !== 'unavailable') {
        const refusal = {
          outcome: 'failure',
          method: attempt.protocol,
          reason: outcome.reason,
        } as const;
        const trail = attempt.trail ?? NO_TRAIL;
        if (outcome.userId === undefined) write(trail, refusal, 'oidc_refused');
        else write(trail, { ...refusal, userId: outcome.userId }, 'oidc_refused_known');
      }
      return outcome;
    },
  };

  async function finish(
    attempt: Parameters<OrgSsoLoginService['finish']>[0],
  ): Promise<OrgSsoOutcome> {
    if (!deps.multi()) return refuse('not_configured', 'single mode');
    if (attempt.started === null) return refuse('failed', 'no sign-in in progress');
    const { orgId, flow } = attempt.started;
    const found = await providerOf(orgId);
    if (!found.ok)
      return refuse(found.reason === 'not_configured' ? 'failed' : found.reason, found.detail);
    // The org moved between OIDC and SAML mid sign-in, or a flow cookie was replayed elsewhere.
    if (found.protocol !== attempt.protocol) {
      return refuse('failed', `the org now signs in with ${found.protocol}`);
    }
    const atExchange = await deps.lifetimesFor();
    let account: OidcAccount;
    try {
      account = await found.provider.finish(
        attempt.callbackQuery,
        flow,
        atExchange.absoluteSeconds,
      );
    } catch (err) {
      if (err instanceof OidcUnavailableError) return refuse('unavailable', describe(err));
      if (err instanceof OidcRejectedError) return refuse('failed', describe(err));
      throw err;
    }
    // As install-wide OIDC: read the policy again after the exchange, and check and issue with it.
    const lifetimes = await deps.lifetimesFor();
    if (
      signInOlderThanPolicy(
        found.provider,
        flow,
        lifetimes.absoluteSeconds,
        account.authTimeMs,
        now(),
      )
    ) {
      return refuse('failed', SIGN_IN_TOO_OLD);
    }
    // Relay has no factor of its own for this sign-in, so the provider's is the only one. An
    // org whose IdP enforces MFA itself but sends no amr (Google) says so with mfa 'idp'. A SAML
    // provider reads its authentication context the same way (D-2218).
    if (found.mfa === 'amr' && !account.mfa) {
      return refuse(
        'mfa_required',
        found.protocol === 'saml'
          ? 'the assertion shows no second factor (authentication context)'
          : 'the ID token shows no second factor (amr)',
      );
    }
    const email = account.email;
    if (email === null || !account.emailVerified) {
      return refuse('no_account', 'the provider vouched for no verified email');
    }
    // The provider may vouch for any email; only one in a domain this org proved counts.
    const domain = domainOf(email);
    if ((await deps.lookup.orgForDomain(domain)) !== orgId) {
      return refuse('no_account', "the email's domain is not verified for this org");
    }
    const requireTotp = (await deps.requireTotpForAdmins?.()) ?? false;
    try {
      return await deps.uow.transaction(async ({ users, sso, sessions, audit }) => {
        const linkedUser = await users.findByIdentity(account.issuer, account.subject);
        let user = linkedUser;
        let created = false;
        if (user === null) {
          const candidate = await users.findByEmail(email);
          if (candidate === null) {
            const id = deps.newUserId();
            const made = await sso.createUser({
              id,
              email,
              displayName: account.name,
              orgId,
              domain,
            });
            if (made === 'email_taken') return refuse('failed', 'the email was taken meanwhile');
            if (made !== 'created')
              return refuse('no_account', `org cannot take members (${made})`);
            user = { id, email, displayName: account.name, disabledAt: null };
            created = true;
          } else {
            // Under enforcement the password is refused anyway, so linking is the only way in;
            // the org verified the domain and the provider verified the email.
            if (candidate.hasLocalLogin && !found.enforced) {
              return refuse(
                'no_account',
                'user has local login, so is not linked by email',
                candidate.id,
              );
            }
            user = candidate;
          }
        }
        if (user.disabledAt !== null) return refuse('no_account', 'user is disabled', user.id);
        // The join comes first, in the D-2212 lock order (member lock, then the users row);
        // linking writes user_identities, which locks the users row too. Any refusal after a
        // write throws, so the unit of work rolls it back.
        let joined = created;
        if (!created) {
          const res = await sso.join(user.id, orgId, domain);
          if (res === 'not_configured' || res === 'no_workspace') {
            return refuse('no_account', `org cannot take members (${res})`, user.id);
          }
          joined = res === 'joined';
          if (res === 'manager' && requireTotp && !(await users.hasTotp(user.id))) {
            return refuse('totp_enrolment_required', 'policy requires Relay TOTP', user.id);
          }
        }
        let linked = false;
        if (linkedUser === null) {
          linked = await users.linkIdentity(user.id, account.issuer, account.subject);
          if (!linked) {
            const holder = await users.findByIdentity(account.issuer, account.subject);
            if (holder?.id !== user.id) {
              throw new Refused(
                refuse('no_account', 'user is linked to another account here', user.id),
              );
            }
          }
        }
        const signedIn = await openSession(sessions, user, 'oidc', {
          lifetimes,
          nowMs: now(),
          userAgent: attempt.userAgent,
          ...(email.toLowerCase() === user.email.toLowerCase()
            ? { verifiedEmail: user.email.toLowerCase() }
            : {}),
        });
        await recordSignIn(audit, attempt.trail ?? NO_TRAIL, user.id, {
          method: found.protocol,
          session_id: signedIn.sessionId,
          linked,
          sso_org_id: orgId,
          joined,
          created,
        });
        return { ok: true, signedIn, orgId, linked, joined, created };
      });
    } catch (err) {
      if (err instanceof Refused) return err.outcome;
      throw err;
    }
  }
}
