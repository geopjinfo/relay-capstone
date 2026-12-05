import { randomUUID } from 'node:crypto';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../apps/api/src/lib/session-token.js';
import { createUserAdminService } from '../../../apps/api/src/services/user-admin-service.js';
import type { ApiHarness } from '../../../apps/api/test/support/api-harness.js';

/** A signed-in workspace admin's session token, minted straight into the sessions table. */
export async function adminSession(h: ApiHarness, email: string): Promise<string> {
  const admin = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email,
    displayName: 'Browser test admin',
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'admin',
  });
  if (!admin.ok) throw new Error(admin.error.message);
  const { token } = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(token),
    userId: admin.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return token;
}
