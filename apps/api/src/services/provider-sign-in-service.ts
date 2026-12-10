import type {
  AccountRepository,
  AuditRepository,
  SessionRepository,
  TermsAcceptanceRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import { randomUUID } from 'node:crypto';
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
import type { SignupGuard } from './signup-guard.js';
import { personalOrgSlug, SLUG_TRIES } from './signup-service.js';
import { termsAcceptance } from './terms-service.js';

export interface ProviderSignInRepositories {
  readonly users: Pick<
    UserRepository,
    'findByIdentity' | 'findByEmail' | 'linkIdentity' | 'hasTotp'
  >;
  readonly account: Pick<
    AccountRepository,
    'unlinkIdentity' | 'profile' | 'endOtherSessions' | 'signUpWithProvider'
  >;
  readonly terms: Pick<TermsAcceptanceRepository, 'accept' | 'hasAccepted' | 'latest'>;
  readonly sessions: SessionRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/**
 * Why a provider sign-in or link didn't finish; the console shows one line for each, and the
 * detail goes to the log only.
 *  - `unavailable`: the provider couldn't be reached.
 *  - `failed`: no flow cookie, a state, nonce or code check failed, or the person declined.
 *  - `no_account`: no Relay account matches, and this was a sign-in, or sign-up is closed.
 *  - `terms_outdated`: a sign-up whose accepted terms version isn't the current one.
 *  - `signup_refused`: a sign-up the REQ-724 checks refused (too many from the network, a
 *    throwaway address), or whose provider doesn't vouch for the address today.
 *  - `link_required`: the email matches an account with TOTP on; sign in with the password and
 *    link from the account page, so the provider can't step around the second factor.
 *  - `identity_taken`: the provider account is linked to another Relay user, or this user
 *    already has another account at the provider.
 *  - `reauth_required`: a link from a session older than 10 minutes; sign in again first.
 */

export type ProviderFailureReason =
  | 'unavailable'
  | 'failed'
  | 'no_account'
  | 'link_required'
  | 'identity_taken'
  | 'reauth_required'
  | 'terms_outdated'
  | 'signup_refused'
  | 'sso_required';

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
    terms?: string | null,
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
    /** The caller's address, for the sign-up limits (REQ-724). */
    readonly ip?: string;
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

const MAX_DISPLAY_NAME = 120;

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
  /**
   * Sign-up with a provider (REQ-720, D-2202): absent, or `open` false, an unknown address is
   * `no_account` as before. The guard is the REQ-724 checks without the captcha, since the
   * provider's own sign-in stands in for it.
   */
  readonly signup?: {
    readonly open: boolean;
    readonly termsVersion: string;
    /** Built without a captcha, which only the email form can answer. */
    readonly guard: SignupGuard;
    readonly newUserId?: () => string;
    /** `org_` or `ws_` plus a ULID (REQ-730); wiring passes @relay/db's newTenantId. */
    readonly newTenantId: (prefix: 'org' | 'ws') => string;
  };
  /**
   * True when an org enforces its own provider for the address (REQ-736, D-2204): such an address
   * gets no new account and no new link by email here; an existing link keeps working.
   */
  readonly ssoRequired?: (email: string) => Promise<boolean>;
  /**
   * The address an open invite went to (REQ-732). A sign-up that carries an invite needs a live
   * one to this address; without this check every invite in a flow is refused.
   */
  readonly invitedAddress?: (token: string) => Promise<string | null>;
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

  type Found = NonNullable<
    Awaited<ReturnType<ProviderSignInRepositories['users']['findByIdentity']>>
  >;
  const newUserId = deps.signup?.newUserId ?? (() => `usr_${randomUUID()}`);

  type Refusal = ProviderOutcome & { ok: false };
  /**
   * The checks a provider sign-up passes before anything is written, outside any transaction:
   * the REQ-724 limits first, so every attempt counts as `POST /signup`'s do, then the terms
   * and whether the provider vouches for the address today. Null when it may go ahead.
   */
  async function vet(
    account: ProviderAccount,
    email: string,
    flow: ProviderFlow,
    ip: string,
  ): Promise<Refusal | null> {
    const signup = deps.signup;
    // Invite-only installs (REQ-729) still take a sign-up that comes from an invite link.
    if (signup === undefined || (!signup.open && flow.invite === null)) {
      return { ok: false, reason: 'no_account', detail: 'sign-up is not open', flow };
    }
    if (ip === '')
      return { ok: false, reason: 'signup_refused', detail: 'no caller address', flow };
    const verdict = await signup.guard({ ip, email, captchaToken: null });
    if (!verdict.ok) return { ok: false, reason: 'signup_refused', detail: verdict.reason, flow };
    if (flow.terms !== signup.termsVersion) {
      return {
        ok: false,
        reason: 'terms_outdated',
        detail: 'accepted terms are not current',
        flow,
      };
    }
    if (!account.emailLinkable) {
      return {
        ok: false,
        reason: 'signup_refused',
        detail: 'provider does not vouch for the email now',
        flow,
      };
    }
    // The column's limit; a longer address can't be stored, so it is refused cleanly here.
    if (email.length > 254) {
      return { ok: false, reason: 'signup_refused', detail: 'email too long', flow };
    }
    // An unchecked invite would skip the personal org and leave the account in no org at all.
    if (flow.invite !== null) {
      const invited =
        deps.invitedAddress === undefined ? null : await deps.invitedAddress(flow.invite);
      if (invited === null) {
        return { ok: false, reason: 'signup_refused', detail: 'invite is not live', flow };
      }
      if (invited !== email.trim().toLowerCase()) {
        return {
          ok: false,
          reason: 'signup_refused',
          detail: 'invite is for another address',
          flow,
        };
      }
    }
    return null;
  }

  /**
   * A new account from a provider (REQ-720, D-2202): verified at once, no password, linked, and
   * a personal org unless it comes from an invite. Only on the sign-up page, where the terms
   * were accepted, and only while the provider vouches for the address today.
   */
  async function signUp(
    repos: Pick<ProviderSignInRepositories, 'account' | 'users' | 'terms' | 'audit'>,
    account: ProviderAccount,
    email: string,
    flow: ProviderFlow,
    vetted: boolean,
    trail: AuthTrail,
  ): Promise<{ readonly ok: true; readonly user: Found } | (ProviderOutcome & { ok: false })> {
    const signup = deps.signup;
    // Only an attempt `vet` passed outside the transaction gets here.
    if (!vetted || flow.intent !== 'signup' || signup === undefined) {
      return { ok: false, reason: 'no_account', detail: 'no user with that email', flow };
    }
    const userId = newUserId();
    // The contract's display-name limit; GitHub's client cuts at the same length.
    const displayName = ((account.name ?? '').trim() || (email.split('@')[0] ?? email)).slice(
      0,
      MAX_DISPLAY_NAME,
    );
    const fromInvite = flow.invite !== null;
    let outcome: Awaited<ReturnType<typeof repos.account.signUpWithProvider>> = 'slug_taken';
    let orgId: string | null = null;
    for (let i = 0; i < SLUG_TRIES && outcome === 'slug_taken'; i++) {
      orgId = fromInvite ? null : signup.newTenantId('org');
      outcome = await repos.account.signUpWithProvider({
        userId,
        email,
        displayName,
        issuer: account.issuer,
        subject: account.subject,
        org:
          orgId === null
            ? null
            : {
                id: orgId,
                name: displayName,
                slug: personalOrgSlug(displayName, email),
                workspaceId: signup.newTenantId('ws'),
              },
      });
    }
    // A sign-up for the same address or provider account committed meanwhile: sign in again.
    if (outcome === 'email_taken' || outcome === 'identity_taken') {
      return { ok: false, reason: 'failed', detail: `concurrent sign-up: ${outcome}`, flow };
    }
    if (outcome === 'slug_taken') throw new Error('could not pick a free slug for a personal org');
    const accepted = await termsAcceptance.accept(repos.terms, {
      userId,
      acceptedVersion: signup.termsVersion,
      current: signup.termsVersion,
      context: 'signup',
    });
    if (!accepted.ok) throw new Error('the current terms version was refused');
    await recordAudit(repos.audit, authSource(trail, userId), {
      area: 'auth',
      action: 'signed_up',
      targetType: 'user',
      targetId: userId,
      summary: { personal_org: orgId, from_invite: fromInvite, provider: flow.provider },
    });
    const user = await repos.users.findByIdentity(account.issuer, account.subject);
    if (user?.id !== userId) throw new Error('the new account is not linked');
    return { ok: true, user };
  }

  return {
    providers: (['google', 'github'] as const).filter((p) => byName.has(p)),

    async start(provider, intent, invite, terms = null) {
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
      const flow = newFlow(
        provider,
        intent,
        invite,
        lifetimes.absoluteSeconds,
        intent === 'signup' ? terms : null,
      );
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
      // A sign-up for an address nobody has is vetted before the write transaction opens: the
      // limits use their own connection, which a transaction must not wait on.
      let vetted = false;
      const email = account.verifiedEmail;
      const signingUp = flow.intent === 'signup' && deps.signup !== undefined;
      if (email !== null && (signingUp || deps.ssoRequired !== undefined)) {
        const known = await deps.uow.transaction(async ({ users }) =>
          ok({
            linked: (await users.findByIdentity(account.issuer, account.subject)) !== null,
            byEmail: (await users.findByEmail(email)) !== null,
          }),
        );
        const unlinked = known.ok && !known.value.linked;
        // A new account or a new link by email would walk around the org's own sign-in; an
        // existing link stays the org's to remove. Asked outside the write transaction, as login does.
        if (
          unlinked &&
          deps.ssoRequired !== undefined &&
          (await deps.ssoRequired(email.trim().toLowerCase()))
        ) {
          return refuse('sso_required', 'org enforces its own provider', flow);
        }
        if (signingUp && unlinked && !known.value.byEmail) {
          const refusal = await vet(account, email, flow, attempt.ip ?? '');
          if (refusal !== null) return refusal;
          vetted = true;
        }
      }
      return deps.uow.transaction(async ({ users, sessions, audit, terms, account: account_ }) => {
        let user = await users.findByIdentity(account.issuer, account.subject);
        let linked = false;
        if (user === null) {
          if (account.verifiedEmail === null) {
            return refuse('no_account', 'unlinked account without a verified email', flow);
          }
          const candidate = await users.findByEmail(account.verifiedEmail);
          if (candidate === null) {
            const made = await signUp(
              { account: account_, users, terms, audit },
              account,
              account.verifiedEmail,
              flow,
              vetted,
              trail,
            );
            if (!made.ok) return made;
            user = made.user;
            linked = true;
          } else {
            if (candidate.disabledAt !== null)
              return refuse('no_account', 'user is disabled', flow);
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
