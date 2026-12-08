import { randomBytes, randomUUID } from 'node:crypto';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../api/src/lib/session-token.js';
import { createUserAdminService } from '../../../api/src/services/user-admin-service.js';
import type { ApiHarness } from '../../../api/test/support/api-harness.js';
import type { TestDatabase } from '../../../../test/harness/test-db.js';

// Shared by the REQ-427 e2e tests that drive the BYOK chain through Relay's api and the gateway.

/** A signed-in workspace admin's headers; the session token goes to `onToken` so a test can search for it. */
export async function signedInAdmin(
  h: ApiHarness,
  onToken: (token: string) => void = () => undefined,
): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `byok-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'admin',
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  onToken(minted.token);
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}

/**
 * Lets the gateway's provisioned login in, with a fresh password, as the database-role test does.
 * The login is cluster-wide: call `reset` once every gateway using it has stopped.
 */
export async function prismLogin(
  tdb: TestDatabase,
): Promise<{ url: string; password: string; reset(): Promise<unknown> }> {
  const password = randomBytes(12).toString('hex');
  await tdb.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  const login = new URL(tdb.url);
  login.username = 'prism_gateway';
  login.password = password;
  return {
    url: login.toString(),
    password,
    reset: () => tdb.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL'),
  };
}
