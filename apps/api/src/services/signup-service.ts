import { randomBytes, randomUUID } from 'node:crypto';
import { isSlug, slugify } from '@relay/contract';
import type {
  AccountRepository,
  AuditRepository,
  TermsAcceptanceRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import { passwordContextWord, type PasswordHasher } from '../lib/password.js';
import {
  queueAccountLink,
  queueFollowUpLink,
  type AccountEmailRepositories,
} from './account-email-service.js';
import type { ResendPolicy } from './account-token-service.js';
import { recordAudit } from './audit.js';
import { authSource, NO_TRAIL, type AuthTrail } from './auth-audit.js';
import { SSO_REQUIRED } from './login-service.js';
import { fail, ok, type Result } from './result.js';
import type { SignupGuard } from './signup-guard.js';
import { termsAcceptance } from './terms-service.js';

export interface SignupRepositories {
  readonly account: Pick<AccountRepository, 'signUp' | 'profile'>;
  readonly users: Pick<UserRepository, 'findByEmail'>;
  readonly tokens: AccountEmailRepositories['tokens'];
  readonly outbox: AccountEmailRepositories['outbox'];
  readonly terms: Pick<TermsAcceptanceRepository, 'accept' | 'hasAccepted' | 'latest'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface SignupRequest {
  readonly email: string;
  readonly password: string;
  readonly displayName: string;
  readonly acceptTermsVersion: string;
  readonly inviteToken: string | null;
  readonly captchaToken: string | null;
}

export interface SignupService {
  signUp(request: SignupRequest, ip: string, trail?: AuthTrail): Promise<Result<null>>;
}

// Slugs are install-wide, so a name alone collides; a few random characters make that rare.
export const SLUG_TRIES = 3;
const suffix = (): string => randomBytes(4).toString('hex').slice(0, 5);
export function personalOrgSlug(displayName: string, email: string): string {
  const base = slugify(displayName) ?? slugify(email.split('@')[0] ?? '') ?? 'org';
  const slug = `${base.slice(0, 34).replace(/-+$/, '')}-${suffix()}`;
  return isSlug(slug) ? slug : `org-${suffix()}`;
}

/**
 * Public sign-up in multi mode (REQ-720, REQ-724, REQ-727; D-2200). The abuse checks run first
 * and count every attempt. Past them the answer is the same whether or not the address has an
 * account, so the form can't tell anyone who signed up: a new address gets an unverified account,
 * a personal org unless the person came from an invite (D-V3-7), the terms acceptance and a
 * verify link, all in one transaction; an address that has an account still waiting to be
 * verified gets a reset link (within the resend limits), which sets the password and verifies
 * the address together; a verified one gets nothing.
 */
export function createSignupService(deps: {
  readonly uow: UnitOfWork<SignupRepositories>;
  readonly hasher: PasswordHasher;
  readonly guard: SignupGuard;
  readonly termsVersion: string;
  readonly publicUrl: string;
  readonly product?: string;
  readonly resendPolicy?: ResendPolicy;
  readonly newUserId?: () => string;
  /** `org_` or `ws_` plus a ULID (REQ-730); wiring passes @relay/db's newTenantId. */
  readonly newTenantId: (prefix: 'org' | 'ws') => string;
  /**
   * Whether an org enforces its own provider for this email's domain (REQ-736, D-2204): such an
   * address gets no password account. Public through /auth/sso/start, so it reveals no account.
   */
  readonly ssoRequired?: (email: string) => Promise<boolean>;
  /**
   * The address an open invite went to (REQ-732). Without it an invite token is refused: an
   * unchecked one would skip the personal org and leave the account in no org at all.
   */
  readonly invitedAddress?: (token: string) => Promise<string | null>;
}): SignupService {
  const links = { publicUrl: deps.publicUrl, product: deps.product ?? 'Relay' };
  const newUserId = deps.newUserId ?? (() => `usr_${randomUUID()}`);

  return {
    async signUp(request, ip, trail = NO_TRAIL) {
      const email = request.email.trim().toLowerCase();
      const verdict = await deps.guard({ ip, email, captchaToken: request.captchaToken });
      if (!verdict.ok) {
        switch (verdict.reason) {
          case 'rate_limited':
            return {
              ok: false,
              error: {
                code: 'rate_limited',
                message: 'Too many sign-ups from this network. Try again later.',
                retryAfterSeconds: verdict.retryAfterSeconds,
              },
            };
          case 'disposable_email':
            return fail(
              'signup_refused',
              'Use an email address you will keep; throwaway ones are refused',
            );
          case 'captcha_failed':
            return fail('signup_refused', 'The bot check failed; reload the page and try again');
          case 'captcha_unavailable':
            return fail(
              'signup_unavailable',
              'Sign-up is unavailable right now. Try again shortly.',
            );
        }
      }
      if (deps.ssoRequired !== undefined && (await deps.ssoRequired(email))) {
        return fail('sso_required', SSO_REQUIRED);
      }
      if (request.acceptTermsVersion !== deps.termsVersion) {
        return fail('terms_outdated', 'The terms changed while the form was open; read them again');
      }
      if (request.inviteToken !== null) {
        const invited =
          deps.invitedAddress === undefined ? null : await deps.invitedAddress(request.inviteToken);
        if (invited === null) {
          return fail('not_found', 'This invite link has expired, been used or been revoked');
        }
        // The token holder already knows the address it went to, so this tells them nothing new.
        if (invited !== email) {
          return fail('invalid_request', 'email: must be the address the invite was sent to');
        }
      }
      // The word itself isn't echoed: it may be part of the password.
      if (passwordContextWord(request.password, email) !== null) {
        return fail(
          'invalid_request',
          'password: must not contain the product name, "workflow", or part of the email address',
        );
      }
      // Hashed for every request past the checks, so a known address takes as long as a new one.
      const passwordHash = await deps.hasher.hash(request.password);
      const displayName = request.displayName.trim();
      return deps.uow.transaction(async ({ account, users, tokens, outbox, terms, audit }) => {
        // Never a verify link for an account that exists: its password may be someone else's,
        // typed when they signed this address up first (D-2200).
        const followUpExisting = async (): Promise<Result<null>> => {
          const existing = await users.findByEmail(email);
          if (existing === null) return ok(null);
          const profile = existing.disabledAt === null ? await account.profile(existing.id) : null;
          if (profile?.emailVerified === false) {
            await queueFollowUpLink(
              { tokens, outbox },
              links,
              existing,
              profile.passwordHash !== null,
              deps.resendPolicy,
            );
          }
          return ok(null);
        };
        if ((await users.findByEmail(email)) !== null) return followUpExisting();
        const userId = newUserId();
        const fromInvite = request.inviteToken !== null;
        let outcome: Awaited<ReturnType<typeof account.signUp>> = 'slug_taken';
        let orgId: string | null = null;
        for (let i = 0; i < SLUG_TRIES && outcome === 'slug_taken'; i++) {
          orgId = fromInvite ? null : deps.newTenantId('org');
          outcome = await account.signUp({
            userId,
            email,
            displayName,
            passwordHash,
            org:
              orgId === null
                ? null
                : {
                    id: orgId,
                    name: displayName,
                    slug: personalOrgSlug(displayName, email),
                    workspaceId: deps.newTenantId('ws'),
                  },
          });
        }
        // Another sign-up for the same address committed first. Its row is visible to the next
        // statement, so treat it as an existing account and retire its verify link.
        if (outcome === 'email_taken') return followUpExisting();
        if (outcome === 'slug_taken') {
          throw new Error('could not pick a free slug for a personal org');
        }
        const accepted = await termsAcceptance.accept(terms, {
          userId,
          acceptedVersion: request.acceptTermsVersion,
          current: deps.termsVersion,
          context: 'signup',
        });
        if (!accepted.ok) return fail<null>('terms_outdated', 'The terms changed; read them again');
        await queueAccountLink(
          { tokens, outbox },
          links,
          'verify_email',
          { id: userId, email, displayName },
          deps.resendPolicy,
        );
        await recordAudit(audit, authSource(trail, userId), {
          area: 'auth',
          action: 'signed_up',
          targetType: 'user',
          targetId: userId,
          summary: { personal_org: orgId, from_invite: fromInvite },
        });
        return ok(null);
      });
    },
  };
}
