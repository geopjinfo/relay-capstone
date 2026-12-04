import { randomUUID } from 'node:crypto';
import type {
  AuditRepository,
  OrgRole,
  UnitOfWork,
  UserRepository,
  WorkspaceRole,
} from '@relay/db';
import { CLI_SOURCE } from '../lib/audit-source.js';
import { MIN_PASSWORD_LENGTH, passwordContextWord, type PasswordHasher } from '../lib/password.js';
import { base32Encode, generateTotpSecret, otpauthUri } from '../lib/totp.js';
import { createTotpVault, type TotpVault } from '../lib/totp-vault.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface NewUserRequest {
  readonly email: string;
  readonly displayName: string | null;
  readonly password: string;
  readonly orgId: string;
  readonly orgRole: OrgRole;
  /** The workspace the user joins and their role there (REQ-213). */
  readonly workspaceId: string;
  readonly workspaceRole: WorkspaceRole;
}

export type NewSsoUserRequest = Omit<NewUserRequest, 'password' | 'workspaceRole'> & {
  readonly workspaceRole: WorkspaceRole | null;
};

export interface UserAdminService {
  create(req: NewUserRequest): Promise<Result<CreatedUser>>;
  /** A user who signs in only through the OIDC provider (REQ-211): no password, no TOTP. */
  createSsoOnly(req: NewSsoUserRequest): Promise<Result<{ readonly userId: string }>>;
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
  /** `audit` writes to the workspace where the operator provisions the user (REQ-215). */
  readonly uow: UnitOfWork<{
    readonly users: UserRepository;
    readonly audit: Pick<AuditRepository, 'append'>;
  }>;
  readonly hasher: PasswordHasher;
  /** Seals the new TOTP secret under the secrets KEK when one is configured (REQ-276). */
  readonly totp?: TotpVault;
}): UserAdminService {
  const vault = deps.totp ?? createTotpVault(null);
  return {
    async create(req) {
      const email = req.email.trim();
      if (!validEmail(email)) return fail('invalid_request', 'email: must be an email address');
      if (req.password.length < MIN_PASSWORD_LENGTH || req.password.length > 256) {
        return fail(
          'invalid_request',
          `password: must be ${String(MIN_PASSWORD_LENGTH)} to 256 characters`,
        );
      }
      // The word itself isn't echoed: it may be part of the password.
      if (passwordContextWord(req.password, email) !== null) {
        return fail(
          'invalid_request',
          'password: must not contain the product name, "workflow", or part of the email address',
        );
      }
      const secret = generateTotpSecret();
      const userId = `usr_${randomUUID()}`;
      const passwordHash = await deps.hasher.hash(req.password);
      return deps.uow.transaction(async ({ users, audit }) => {
        const outcome = await users.createLocal({
          id: userId,
          email,
          displayName: req.displayName,
          passwordHash,
          totp: vault.seal(userId, secret),
          orgId: req.orgId,
          orgRole: req.orgRole,
          workspaceId: req.workspaceId,
          workspaceRole: req.workspaceRole,
        });
        if (outcome === 'email_taken')
          return fail('invalid_request', 'email: a user with it exists');
        await recordAudit(audit, CLI_SOURCE, created(userId, req, 'local'));
        return ok({
          userId,
          otpauthUri: otpauthUri(secret, email),
          totpSecretBase32: base32Encode(secret),
        });
      });
    },

    async createSsoOnly(req) {
      const email = req.email.trim();
      if (!validEmail(email)) return fail('invalid_request', 'email: must be an email address');
      const userId = `usr_${randomUUID()}`;
      return deps.uow.transaction(async ({ users, audit }) => {
        const outcome = await users.createSsoOnly({
          id: userId,
          email,
          displayName: req.displayName,
          orgId: req.orgId,
          orgRole: req.orgRole,
          workspaceId: req.workspaceId,
          workspaceRole: req.workspaceRole,
        });
        if (outcome === 'email_taken')
          return fail('invalid_request', 'email: a user with it exists');
        await recordAudit(audit, CLI_SOURCE, created(userId, req, 'sso'));
        return ok({ userId });
      });
    },
  };
}

/** Never the email, password or TOTP secret: the id, the roles and how they sign in. */
function created(userId: string, req: NewSsoUserRequest, signIn: 'local' | 'sso') {
  return {
    area: 'members',
    action: 'user_created',
    targetType: 'user',
    targetId: userId,
    summary: {
      after: { org_role: req.orgRole, workspace_role: req.workspaceRole, sign_in: signIn },
    },
  } as const;
}

function validEmail(email: string): boolean {
  return EMAIL.test(email) && email.length <= 254;
}
