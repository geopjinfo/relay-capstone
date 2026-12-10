import type {
  AccountRepository,
  AuditRepository,
  SessionRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import type { SignInProvider } from '@relay/contract';
import { OidcRejectedError, OidcUnavailableError } from '../lib/oidc-client.js';
import {
  newFlow,
  type ProviderAccount,
  type ProviderFlow,
  type ProviderIntent,
  type SignInProviderClient,
} from '../lib/sign-in-providers.js';
import { RECENT_SIGN_IN_SECONDS } from './account-service.js';
import { recordAudit } from './audit.js';
import { authSource, NO_TRAIL, recordSignIn, type AuthTrail } from './auth-audit.js';
import { openSession, type SessionLifetimes, type SignedIn } from './login-service.js';
import { fail, ok, type Result } from './result.js';

export interface ProviderSignInRepositories {
  readonly users: Pick<
    UserRepository,
    'findByIdentity' | 'findByEmail' | 'linkIdentity' | 'hasTotp'
  >;
  readonly account: Pick<AccountRepository, 'unlinkIdentity' | 'profile' | 'endOtherSessions'>;
  readonly sessions: SessionRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/**
 * Why a provider sign-in or link didn't finish; the console shows one line for each, and the
 * detail goes to the log only.
 *  - `unavailable`: the provider couldn't be reached.
 *  - `failed`: no flow cookie, a state, nonce or code check failed, or the person declined.
 *  - `no_account`: no Relay account matches (sign-up from a provider comes with REQ-720).
 *  - `link_required`: the email matches an account with TOTP on; sign in with the password and
 *    link from the account page, so the provider can't step around the second factor.
 *  - `identity_taken`: the provider account is linked to another Relay user, or this user
 *    already has another account at the provider.
 *  - `reauth_required`: a link from a session older than 10 minutes; sign in again first.
 */

export type ProviderFailureReason =
  'unavailable' | 'failed' | 'no_account' | 'link_required' | 'identity_taken' | 'reauth_required';

export type ProviderOutcome =
  | {
      readonly ok: true;
      readonly kind: 'signed_in';
      readonly signedIn: SignedIn;
      readonly linked: boolean;
      readonly flow: ProviderFlow;
    }
  | { readonly ok: true; readonly kind: 'linked'; readonly flow: ProviderFlow }
  | {
      readonly ok: false;
      readonly reason: ProviderFailureReason;
      readonly detail: string;
      readonly flow: ProviderFlow | null;
    };

export interface ProviderSignInService {
  /** The providers configured on this install, in a stable order. */
  readonly providers: readonly SignInProvider[];
  start(
    provider: SignInProvider,
    intent: ProviderIntent,
    invite: string | null,
  ): Promise<
    | { readonly ok: true; readonly url: URL; readonly flow: ProviderFlow }
    | {
        readonly ok: false;
        readonly reason: 'unavailable' | 'not_configured';
        readonly detail: string;
      }
  >;
  finish(attempt: {
    readonly provider: SignInProvider;
    readonly callbackQuery: string;
    readonly flow: ProviderFlow | null;
    /** The signed-in session, read from the cookie; a link needs a recent one. */
    readonly session: { readonly userId: string; readonly signedInAt: Date } | null;
    readonly userAgent: string | null;
    readonly trail?: AuthTrail;
  }): Promise<ProviderOutcome>;
  /** Unlinks and ends every other session of the user, those the provider opened included. */
  unlink(
    caller: { readonly userId: string; readonly sessionId: string },
    provider: SignInProvider,
    trail?: AuthTrail,
  ): Promise<Result<null>>;
  /** Whether a session is fresh enough to link a provider (signed in within 10 minutes). */
  recent(signedInAt: Date): boolean;
}

const describe = (err: Error): string =>
  err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;

/**
 * Sign in with Google or GitHub, and link or unlink them from the account page (REQ-722,
 * D-2134). A provider account is found by its issuer and subject. On its first use it links to
 * the Relay account with the same email, only while the provider still vouches for the address,
 * Relay verified it too and the account has no TOTP; otherwise the person signs in as before and
 * links from the account page, which needs a sign-in within the last 10 minutes. An invite in the flow
 * is carried through to the console, which accepts it once signed in (REQ-732).
 */
export function createProviderSignInService(deps: {
  readonly clients: readonly SignInProviderClient[];
  readonly uow: UnitOfWork<ProviderSignInRepositories>;
  readonly lifetimesFor: () => Promise<SessionLifetimes>;
  readonly now?: () => number;
}): ProviderSignInService {
  const now = deps.now ?? Date.now;
  const recent = (signedInAt: Date): boolean =>
    now() - signedInAt.getTime() <= RECENT_SIGN_IN_SECONDS * 1_000;
  const byName = new Map(deps.clients.map((c) => [c.name, c]));
  const refuse = (
    reason: ProviderFailureReason,
    detail: string,
    flow: ProviderFlow | null,
  ): ProviderOutcome => ({ ok: false, reason, detail, flow });

  return {
    providers: (['google', 'github'] as const).filter((p) => byName.has(p)),

    async start(provider, intent, invite) {
      const client = byName.get(provider);
      if (client === undefined) {
        return { ok: false, reason: 'not_configured', detail: `${provider} is not configured` };
      }
      let lifetimes: SessionLifetimes;
      try {
        lifetimes = await deps.lifetimesFor();
      } catch {
        return { ok: false, reason: 'unavailable', detail: 'session settings lookup failed' };
      }
      const flow = newFlow(provider, intent, invite, lifetimes.absoluteSeconds);
      try {
        return { ok: true, url: await client.begin(flow), flow };
      } catch (err) {
        if (err instanceof OidcUnavailableError) {
          return { ok: false, reason: 'unavailable', detail: describe(err) };
        }
        throw err;
      }
    },

    async finish(attempt) {
      const flow = attempt.flow;
      // The cookie names the provider it was made for; a callback at another path is forged.
      if (flow === null || flow.provider !== attempt.provider) {
        return refuse('failed', 'no sign-in in progress for this provider', null);
      }
      const client = byName.get(flow.provider);
      if (client === undefined) return refuse('unavailable', 'provider not configured', flow);
      let account: ProviderAccount;
      try {
        account = await client.finish(attempt.callbackQuery, flow);
      } catch (err) {
        if (err instanceof OidcUnavailableError) return refuse('unavailable', describe(err), flow);
        if (err instanceof OidcRejectedError) return refuse('failed', describe(err), flow);
        throw err;
      }
      const trail = attempt.trail ?? NO_TRAIL;
      if (flow.intent === 'link') {
        // Checked again here: the session must still be fresh when the link is made.
        if (attempt.session === null || !recent(attempt.session.signedInAt)) {
          return refuse('reauth_required', 'link without a recent sign-in', flow);
        }
        return link(attempt.session.userId, account, flow, trail);
      }
      const lifetimes = await deps.lifetimesFor();
      return deps.uow.transaction(async ({ users, sessions, audit, account: account_ }) => {
        let user = await users.findByIdentity(account.issuer, account.subject);
        let linked = false;
        if (user === null) {
          if (account.verifiedEmail === null) {
            return refuse('no_account', 'unlinked account without a verified email', flow);
          }
          const candidate = await users.findByEmail(account.verifiedEmail);
          if (candidate === null) return refuse('no_account', 'no user with that email', flow);
          if (candidate.disabledAt !== null) return refuse('no_account', 'user is disabled', flow);
          if (!account.emailLinkable) {
            return refuse('link_required', 'provider does not vouch for the email now', flow);
          }
          // Whoever made an account on an address they never proved must not gain the owner's
          // provider sign-in (pre-account takeover).
          if ((await account_.profile(candidate.id))?.emailVerified !== true) {
            return refuse('link_required', 'the Relay account email is not verified', flow);
          }
          if (await users.hasTotp(candidate.id)) {
            return refuse('link_required', 'user has TOTP, so is not linked by email', flow);
          }
          if (
            !(await users.linkIdentity(
              candidate.id,
              account.issuer,
              account.subject,
              account.verifiedEmail,
            ))
          ) {
            const holder = await users.findByIdentity(account.issuer, account.subject);
            if (holder?.id !== candidate.id) {
              return refuse('identity_taken', 'user has another account at this provider', flow);
            }
          } else {
            linked = true;
            await recordAudit(audit, authSource(trail, candidate.id), {
              area: 'auth',
              action: 'identity_linked',
              targetType: 'user',
              targetId: candidate.id,
              summary: { provider: flow.provider, by: 'verified_email' },
            });
          }
          user = candidate;
        }
        if (user.disabledAt !== null) return refuse('no_account', 'user is disabled', flow);
        const signedIn = await openSession(sessions, user, 'oidc', {
          lifetimes,
          nowMs: now(),
          userAgent: attempt.userAgent,
          ...(account.verifiedEmail === user.email.toLowerCase()
            ? { verifiedEmail: account.verifiedEmail }
            : {}),
        });
        await recordSignIn(audit, trail, user.id, {
          method: flow.provider,
          session_id: signedIn.sessionId,
          linked,
        });
        return { ok: true, kind: 'signed_in', signedIn, linked, flow };
      });
    },

    recent,

    async unlink({ userId, sessionId }, provider, trail = NO_TRAIL) {
      const issuer = byName.get(provider)?.issuer;
      if (issuer === undefined) return fail('not_found', `${provider} is not linked`);
      return deps.uow.transaction(async ({ account, audit }) => {
        const outcome = await account.unlinkIdentity(userId, issuer);
        if (outcome === 'not_linked') return fail<null>('not_found', `${provider} is not linked`);
        if (outcome === 'last_method') {
          return fail<null>(
            'last_sign_in_method',
            'Add a password or link another provider before unlinking this one',
          );
        }
        await recordAudit(audit, authSource(trail, userId), {
          area: 'auth',
          action: 'identity_unlinked',
          targetType: 'user',
          targetId: userId,
          summary: {
            provider,
            other_sessions_ended: await account.endOtherSessions(userId, sessionId),
          },
        });
        return ok(null);
      });
    },
  };

  async function link(
    userId: string,
    account: ProviderAccount,
    flow: ProviderFlow,
    trail: AuthTrail,
  ): Promise<ProviderOutcome> {
    return deps.uow.transaction(async ({ users, audit }) => {
      const holder = await users.findByIdentity(account.issuer, account.subject);
      if (holder !== null) {
        return holder.id === userId
          ? ({ ok: true, kind: 'linked', flow } as const)
          : refuse('identity_taken', 'provider account is linked to another user', flow);
      }
      if (
        !(await users.linkIdentity(userId, account.issuer, account.subject, account.verifiedEmail))
      ) {
        return refuse('identity_taken', 'user already has another account at this provider', flow);
      }
      await recordAudit(audit, authSource(trail, userId), {
        area: 'auth',
        action: 'identity_linked',
        targetType: 'user',
        targetId: userId,
        summary: { provider: flow.provider, by: 'account_page' },
      });
      return { ok: true, kind: 'linked', flow } as const;
    });
  }
}
