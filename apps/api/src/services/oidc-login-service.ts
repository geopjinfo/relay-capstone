import type {
  AccessRepository,
  AuditRepository,
  OrgSsoSignInRepository,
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
import { roleAllows } from '../lib/permissions.js';
import { mappable, roleForGroups, type GroupRoles } from '../lib/oidc-presets.js';
import { recordAudit } from './audit.js';
import {
  authSource,
  createAuthSampler,
  createRefusalWriter,
  DEFAULT_AUTH_SAMPLER,
  NO_TRAIL,
  recordSignIn,
  type AuthSampler,
  type InFlight,
  type AuthTrail,
} from './auth-audit.js';
import { openSession, type SessionLifetimes, type SignedIn } from './login-service.js';

/**
 * Why a sign-in through the provider didn't finish. The console shows one line for each; the
 * detail goes to the log only.
 *  - `unavailable`: the settings lookup failed or the provider's metadata or keys couldn't be fetched.
 *  - `failed`: no flow cookie, a state, nonce or signature check failed, or the code was refused.
 *  - `no_account`: the account proved itself but no enabled Relay user matches it.
 *  - `mfa_required`: the provider didn't show a second factor and RELAY_OIDC_MFA is `amr`.
 */
export type OidcFailureReason =
  | 'unavailable'
  | 'failed'
  | 'no_account'
  | 'mfa_required'
  | 'totp_enrolment_required'
  // An org enforces its own provider for the user's email domain (REQ-736 part three).
  | 'sso_required';

export type OidcOutcome =
  | { readonly ok: true; readonly signedIn: SignedIn; readonly linked: boolean }
  | {
      readonly ok: false;
      readonly reason: OidcFailureReason;
      readonly detail: string;
      /** The Relay user the account matched, when it did: the audit row's target. */
      readonly userId?: string;
    };

export interface OidcLoginService {
  start(): Promise<
    | { readonly ok: true; readonly url: URL; readonly flow: OidcFlow }
    | { readonly ok: false; readonly reason: 'unavailable'; readonly detail: string }
  >;
  finish(attempt: {
    readonly callbackQuery: string;
    readonly flow: OidcFlow | null;
    readonly userAgent: string | null;
    readonly trail?: AuthTrail;
  }): Promise<OidcOutcome>;
}

/** The error and its cause's message, for the log: which check failed or what didn't answer. */
function describe(err: Error): string {
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

// The larger of the adapters' clock allowances (openid-client 30 s, SAML 60 s), so an unchanged
// policy never refuses what the exchange accepted.
const AUTH_TIME_SKEW_MS = 60_000;

/**
 * Whether the provider's sign-in is older than this flow allows under the policy read after the
 * exchange (REQ-436): a slow provider can outlast a policy change. Shared with org SSO.
 */
export function signInOlderThanPolicy(
  provider: Pick<OidcProvider, 'freshnessSeconds'>,
  flow: OidcFlow,
  absoluteSeconds: number,
  authTimeMs: number,
  nowMs: number,
): boolean {
  const freshFor =
    provider.freshnessSeconds?.(flow, absoluteSeconds) ??
    Math.min(flow.maxAgeSeconds, absoluteSeconds);
  return nowMs - authTimeMs > freshFor * 1_000 + AUTH_TIME_SKEW_MS;
}

/** The refusal detail when signInOlderThanPolicy holds. */
export const SIGN_IN_TOO_OLD = 'provider sign-in is older than the current session policy allows';

const refuse = (reason: OidcFailureReason, detail: string, userId?: string): OidcOutcome => ({
  ok: false,
  reason,
  detail,
  ...(userId === undefined ? {} : { userId }),
});

/**
 * OIDC sign-in (REQ-211 part two, D-289). A user signs in through the provider only if an
 * operator created them first: there is no sign-up. The provider account is found by its
 * issuer and `sub`. On an account's first sign-in it is linked to the SSO-only user (no local
 * password) with the same verified email. Later sign-ins still identify the user by issuer and subject.
 * A matching verified claim on that sign-in may also be used for invite acceptance (REQ-435).
 */
export function createOidcLoginService(deps: {
  readonly provider: OidcProvider;
  readonly uow: UnitOfWork<{
    readonly users: UserRepository;
    readonly access: Pick<AccessRepository, 'accessOf' | 'syncRole'>;
    readonly sessions: SessionRepository;
    readonly audit: Pick<AuditRepository, 'append'>;
    readonly orgSso: Pick<OrgSsoSignInRepository, 'enforcedOrgFor'>;
  }>;
  readonly lifetimes: SessionLifetimes;
  readonly lifetimesFor?: () => Promise<SessionLifetimes>;
  readonly requireTotpForAdmins?: () => Promise<boolean>;
  /** Whether orgs may enforce their own provider here (REQ-736 part three): multi mode, the flag. */
  readonly orgSsoEnforcement?: () => boolean;
  /** What the audit rows name (REQ-737): a SAML IdP behind the same sign-in. The session is 'oidc'. */
  readonly method?: 'oidc' | 'saml';
  readonly now?: () => number;
  readonly sampler?: AuthSampler;
  /** Shared with shutdown, which waits for these rows (D-303). */
  readonly inFlight?: InFlight;
  readonly log?: { warn(obj: object, msg: string): void };
  /**
   * The ID token must show MFA (RELAY_OIDC_MFA=amr, REQ-276). False when the operator says the
   * provider enforces it (`idp`); absent is true, so the safe side is the default.
   */
  readonly requireMfa?: boolean;
  /** Google Workspace (REQ-472): an account whose `hd` isn't this domain is refused. */
  readonly hostedDomain?: string;
  /**
   * Group roles (REQ-472, D-1492): at each sign-in a member's workspace role becomes the highest
   * one their groups map to. No mapped group leaves it as it is, and an owner is never changed.
   */
  readonly groupRoles?: GroupRoles;
}): OidcLoginService {
  const now = deps.now ?? Date.now;
  const method = deps.method ?? 'oidc';
  const lifetimesFor = deps.lifetimesFor ?? (() => Promise.resolve(deps.lifetimes));
  const write = createRefusalWriter({
    uow: deps.uow,
    sampler: deps.sampler ?? createAuthSampler(DEFAULT_AUTH_SAMPLER),
    inFlight: deps.inFlight,
    log: deps.log,
  });
  // Anyone can hit the callback, so refusals are sampled; one that matched a user names it, in
  // a sample of its own so a flood of strangers can't hide it. There is no lockout behind
  // these, so even targeted ones are capped. A provider outage is the log's (D-303).
  const audited = (outcome: OidcOutcome, trail: AuthTrail): OidcOutcome => {
    if (outcome.ok || outcome.reason === 'unavailable') return outcome;
    const refusal = { outcome: 'failure', method, reason: outcome.reason } as const;
    if (outcome.userId === undefined) write(trail, refusal, 'oidc_refused');
    else write(trail, { ...refusal, userId: outcome.userId }, 'oidc_refused_known');
    return outcome;
  };
  return {
    async start() {
      let lifetimes: SessionLifetimes;
      try {
        lifetimes = await lifetimesFor();
      } catch {
        return { ok: false, reason: 'unavailable', detail: 'session settings lookup failed' };
      }
      try {
        const { url, flow } = await deps.provider.begin(lifetimes.absoluteSeconds);
        return { ok: true, url, flow };
      } catch (err) {
        if (err instanceof OidcUnavailableError) {
          return { ok: false, reason: 'unavailable', detail: describe(err) };
        }
        throw err;
      }
    },

    async finish(attempt) {
      return audited(await finish(attempt), attempt.trail ?? NO_TRAIL);
    },
  };

  // The sign-in itself; finish() above adds the refusal's audit row.
  async function finish(attempt: Parameters<OidcLoginService['finish']>[0]): Promise<OidcOutcome> {
    if (attempt.flow === null) return refuse('failed', 'no sign-in in progress');
    const atExchange = await lifetimesFor();
    let account: OidcAccount;
    try {
      account = await deps.provider.finish(
        attempt.callbackQuery,
        attempt.flow,
        atExchange.absoluteSeconds,
      );
    } catch (err) {
      if (err instanceof OidcUnavailableError) return refuse('unavailable', describe(err));
      if (err instanceof OidcRejectedError) return refuse('failed', describe(err));
      throw err;
    }
    // A slow provider can outlast a policy change, so read it again and check and issue with it.
    const lifetimes = await lifetimesFor();
    if (
      signInOlderThanPolicy(
        deps.provider,
        attempt.flow,
        lifetimes.absoluteSeconds,
        account.authTimeMs,
        now(),
      )
    ) {
      return refuse('failed', SIGN_IN_TOO_OLD);
    }
    // Before any lookup: an SSO sign-in has no factor in Relay, so the provider's is the only
    // second factor there is (ASVS 6.8.4). That holds for a local user linked by hand too.
    if (deps.requireMfa !== false && !account.mfa) {
      return refuse('mfa_required', 'the ID token shows no second factor (amr)');
    }
    // Google signs in any Google account, so the Workspace domain is the tenant check.
    if (deps.hostedDomain !== undefined && account.hostedDomain !== deps.hostedDomain) {
      return refuse('no_account', 'account is not in the Google Workspace domain');
    }
    const requireTotp = (await deps.requireTotpForAdmins?.()) ?? false;
    return deps.uow.transaction(async ({ users, sessions, audit, access, orgSso }) => {
      const linkedUser = await users.findByIdentity(account.issuer, account.subject);
      let user = linkedUser;
      if (user === null) {
        if (account.email === null || !account.emailVerified) {
          return refuse('no_account', 'unlinked account without a verified email');
        }
        const candidate = await users.findByEmail(account.email);
        if (candidate === null) return refuse('no_account', 'no user with that email');
        if (candidate.disabledAt !== null) {
          return refuse('no_account', 'user is disabled', candidate.id);
        }
        // A local user's password and TOTP must not be bypassed by whoever proves the same
        // email at the provider; an operator links such a user by hand (RUNBOOK).
        if (candidate.hasLocalLogin) {
          return refuse(
            'no_account',
            'user has local login, so is not linked by email',
            candidate.id,
          );
        }
        user = candidate;
      }
      if (user.disabledAt !== null) return refuse('no_account', 'user is disabled', user.id);
      // The org chose its own provider for these people, so the install-wide one stands aside.
      // Read on the transaction's own connection, so a burst of callbacks can't each hold one
      // connection while waiting for a second.
      if (
        deps.orgSsoEnforcement?.() === true &&
        (await orgSso.enforcedOrgFor(user.email.toLowerCase())) !== null
      ) {
        return refuse('sso_required', "the user's org enforces its own provider", user.id);
      }
      const member = await access.accessOf(user.id);
      // The role this sign-in will leave: what the groups map to, for a member who isn't an owner.
      const mapped =
        deps.groupRoles === undefined || member === null || !mappable(member.role)
          ? null
          : roleForGroups(account.groups, deps.groupRoles);
      if (requireTotp) {
        if (
          member !== null &&
          roleAllows(mapped ?? member.role, 'settings:manage') &&
          !(await users.hasTotp(user.id))
        ) {
          return refuse('totp_enrolment_required', 'workspace policy requires Relay TOTP', user.id);
        }
      }
      let linked = false;
      if (linkedUser === null) {
        linked = await users.linkIdentity(
          user.id,
          account.issuer,
          account.subject,
          account.emailVerified ? account.email : null,
        );
        if (!linked) {
          // Another sign-in may have just made this same link; anything else is a clash.
          const holder = await users.findByIdentity(account.issuer, account.subject);
          if (holder?.id !== user.id) {
            return refuse(
              'no_account',
              'user is linked to another account at this provider',
              user.id,
            );
          }
        }
      }
      // Last, after every refusal: a refused sign-in returns ok: false and still commits, so a
      // role written earlier would outlive it.
      if (mapped !== null) {
        const before = await access.syncRole(user.id, mapped);
        if (before !== null)
          await recordAudit(audit, authSource(attempt.trail ?? NO_TRAIL, user.id), {
            area: 'members',
            action: 'role_set',
            targetType: 'user',
            targetId: user.id,
            summary: { before: { role: before }, after: { role: mapped }, via: 'oidc_groups' },
          });
      }
      const signedIn = await openSession(sessions, user, 'oidc', {
        lifetimes,
        nowMs: now(),
        userAgent: attempt.userAgent,
        ...(account.emailVerified && account.email?.toLowerCase() === user.email.toLowerCase()
          ? { verifiedEmail: user.email.toLowerCase() }
          : {}),
      });
      await recordSignIn(audit, attempt.trail ?? NO_TRAIL, user.id, {
        method,
        session_id: signedIn.sessionId,
        linked,
      });
      return { ok: true, signedIn, linked };
    });
  }
}
