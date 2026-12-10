import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { WORKSPACE_HEADER } from '@relay/contract';
import { createSessionRepository, type Database } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../src/lib/session-token.js';

/** A signed-in session for `userId`, naming `workspaceId` on every request (REQ-710). */
export async function sessionFor(
  db: Kysely<Database>,
  userId: string,
  workspaceId: string,
): Promise<Record<string, string>> {
  const minted = mintSessionToken();
  await createSessionRepository(db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId,
    method: 'local',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  const [cookie] = sessionCookie(minted.token, 3600).split(';');
  if (cookie === undefined) throw new Error('missing session cookie');
  return { cookie, 'x-relay-csrf': '1', [WORKSPACE_HEADER]: workspaceId };
}
