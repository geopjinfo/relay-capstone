import { randomUUID } from 'node:crypto';
import type {
  AccountRepository,
  AccountTokenRepository,
  AuditRepository,
  EmailOutboxRepository,
  UnitOfWork,
  UserRepository,
} from '@relay/db';
import { passwordContextWord, type PasswordHasher } from '../lib/password.js';
import { accountTokens, type ResendPolicy } from './account-token-service.js';
import { renderAccountEmail, type AccountEmail } from './account-email-templates.js';
import { recordAudit } from './audit.js';
import { authSource, NO_TRAIL, type AuthTrail } from './auth-audit.js';
import { fail, ok, type Result } from './result.js';

export interface AccountEmailRepositories {
  readonly tokens: Pick<AccountTokenRepository, 'issue' | 'spend' | 'issuedSince'>;
  readonly outbox: Pick<EmailOutboxRepository, 'enqueue'>;
  readonly users: Pick<UserRepository, 'findByEmail'>;
  readonly account: Pick<
    AccountRepository,
    'profile' | 'setPassword' | 'markEmailVerified' | 'endAllSessions'
  >;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface AccountEmailService {
  /** `POST /auth/reset`: queues a reset link when the address has an account; silent either way. */
  requestReset(email: string): Promise<void>;
  confirmReset(token: string, password: string, trail?: AuthTrail): Promise<Result<null>>;
  verifyEmail(token: string, trail?: AuthTrail): Promise<Result<null>>;
  /** `POST /signup/resend`: queues a new link when the account's email isn't verified yet. */
  resendVerification(email: string): Promise<void>;
}

/**
 * Password reset by email and email verification (REQ-721, REQ-723, D-2136). The requests answer
 * the same whether or not the address has an account, and a throttle that says no is silent too,
 * so neither route tells anyone who is signed up. The link, the token row and the outbox row are
 * written in one transaction, so a link is never queued for a token that didn't commit; the
 * worker sends it. Spending either link proves the person reads the inbox, so both mark the
 * address verified. A reset ends every session, keeps API keys, and sets the password through
 * the same fenced owner's function as a change (D-2132).
 */
export function createAccountEmailService(deps: {
  readonly uow: UnitOfWork<AccountEmailRepositories>;
  readonly hasher: PasswordHasher;
  /** RELAY_PUBLIC_URL, which every link starts with. */
  readonly publicUrl: string;
  readonly product?: string;
  readonly resendPolicy?: ResendPolicy;
}): AccountEmailService {
  const render = (email: AccountEmail) =>
    renderAccountEmail(email, { publicUrl: deps.publicUrl, product: deps.product ?? 'Relay' });

  /** Issues a link of `purpose` to the user and queues its email, unless the throttle says no. */
  const send = (purpose: 'verify_email' | 'reset_password', rawEmail: string) =>
    deps.uow.transaction(async ({ tokens, outbox, users, account }) => {
      const user = await users.findByEmail(rawEmail.trim().toLowerCase());
      if (user === null || user.disabledAt !== null) return { ok: true };
      if (purpose === 'verify_email' && (await account.profile(user.id))?.emailVerified !== false) {
        return { ok: true };
      }
      const allowed = await accountTokens.mayResend(
        tokens,
        { purpose, subject: user.id, email: user.email },
        deps.resendPolicy,
      );
      if (!allowed.ok) return { ok: true };
      const minted = await accountTokens.issue(tokens, {
        purpose,
        subject: user.id,
        email: user.email,
      });
      const mail = render(
        purpose === 'verify_email'
          ? { template: 'verify_email', token: minted.token, displayName: user.displayName }
          : { template: 'reset_password', token: minted.token },
      );
      await outbox.enqueue({
        id: `eml_${randomUUID()}`,
        template: purpose,
        to: user.email,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
      return { ok: true };
    });

  return {
    async requestReset(email) {
      await send('reset_password', email);
    },

    async resendVerification(email) {
      await send('verify_email', email);
    },

    async confirmReset(token, password, trail = NO_TRAIL) {
      return deps.uow.transaction(async ({ tokens, account, audit }) => {
        const spent = await accountTokens.spend(tokens, token, 'reset_password');
        if (!spent.ok) return fail<null>(spent.reason, 'This reset link can no longer be used');
        const userId = spent.token.subject;
        const profile = await account.profile(userId);
        // Disabled since the link went out, or the address changed: the link proves neither.
        if (profile === null || profile.email.toLowerCase() !== spent.token.email.toLowerCase()) {
          return fail<null>('token_invalid', 'This reset link can no longer be used');
        }
        // The word itself isn't echoed: it may be part of the password.
        if (passwordContextWord(password, profile.email) !== null) {
          return fail<null>(
            'invalid_request',
            'password: must not contain the product name, "workflow", or part of the email address',
          );
        }
        // Hashed only after a live link is spent, so made-up tokens can't buy argon2 time; the
        // spend's row lock is held for the hash, tens of milliseconds and no network call.
        const newHash = await deps.hasher.hash(password);
        if (!(await account.setPassword(userId, profile.passwordHash, newHash))) {
          return fail<null>(
            'revision_conflict',
            'The password changed meanwhile; ask for a new link',
          );
        }
        await account.markEmailVerified(userId);
        const ended = await account.endAllSessions(userId);
        await recordAudit(audit, authSource(trail, userId), {
          area: 'auth',
          action: 'password_reset',
          targetType: 'user',
          targetId: userId,
          summary: { sessions_ended: ended },
        });
        return ok(null);
      });
    },

    async verifyEmail(token, trail = NO_TRAIL) {
      return deps.uow.transaction(async ({ tokens, account, audit }) => {
        const spent = await accountTokens.spend(tokens, token, 'verify_email');
        if (!spent.ok) return fail<null>(spent.reason, 'This link can no longer be used');
        const userId = spent.token.subject;
        // The link was sent to this address; an account whose email changed since isn't verified by it.
        const profile = await account.profile(userId);
        if (profile === null || profile.email.toLowerCase() !== spent.token.email.toLowerCase()) {
          return fail<null>('token_invalid', 'This link can no longer be used');
        }
        await account.markEmailVerified(userId);
        await recordAudit(audit, authSource(trail, userId), {
          area: 'auth',
          action: 'email_verified',
          targetType: 'user',
          targetId: userId,
          summary: {},
        });
        return ok(null);
      });
    },
  };
}
