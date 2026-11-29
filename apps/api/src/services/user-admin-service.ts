import { randomUUID } from 'node:crypto';
import type { OrgRole, UnitOfWork, UserRepository } from '@relay/db';
import { MIN_PASSWORD_LENGTH, type PasswordHasher } from '../lib/password.js';
import { base32Encode, generateTotpSecret, otpauthUri } from '../lib/totp.js';
import { fail, ok, type Result } from './result.js';

export interface NewUserRequest {
  readonly email: string;
  readonly displayName: string | null;
  readonly password: string;
  readonly orgId: string;
  readonly orgRole: OrgRole;
}

export interface CreatedUser {
  readonly userId: string;
  /** For the authenticator app; shown once, never stored in this form or logged. */
  readonly otpauthUri: string;
  readonly totpSecretBase32: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * The operator's way to add a local user (REQ-211), until invites (REQ-435) and the setup
 * wizard (REQ-431) exist. TOTP is enrolled at creation, since local login requires it.
 */
export function createUserAdminService(deps: {
  readonly uow: UnitOfWork<{ readonly users: UserRepository }>;
  readonly hasher: PasswordHasher;
}): { create(req: NewUserRequest): Promise<Result<CreatedUser>> } {
  return {
    async create(req) {
      const email = req.email.trim();
      if (!EMAIL.test(email) || email.length > 254) {
        return fail('invalid_request', 'email: must be an email address');
      }
      if (req.password.length < MIN_PASSWORD_LENGTH || req.password.length > 256) {
        return fail(
          'invalid_request',
          `password: must be ${String(MIN_PASSWORD_LENGTH)} to 256 characters`,
        );
      }
      const secret = generateTotpSecret();
      const userId = `usr_${randomUUID()}`;
      const passwordHash = await deps.hasher.hash(req.password);
      return deps.uow.transaction(async ({ users }) => {
        const outcome = await users.createLocal({
          id: userId,
          email,
          displayName: req.displayName,
          passwordHash,
          totpSecret: secret,
          orgId: req.orgId,
          orgRole: req.orgRole,
        });
        if (outcome === 'email_taken')
          return fail('invalid_request', 'email: a user with it exists');
        return ok({
          userId,
          otpauthUri: otpauthUri(secret, email),
          totpSecretBase32: base32Encode(secret),
        });
      });
    },
  };
}
