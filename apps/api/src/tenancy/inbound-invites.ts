import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import { createTenantLookupRepository, type Database } from '@relay/db';
import type { AuthTrail } from '../lib/audit-source.js';
import type { MembersService } from '../services/members-service.js';
import { fail } from '../services/result.js';
import { inWorkspaceOf } from './inbound.js';
import { tenancyMode } from './request-tenant.js';

const sha256 = (token: string): Buffer => createHash('sha256').update(token).digest();

/**
 * Multi mode (REQ-713 part two): an invitation's token names its workspace. The person accepting
 * isn't a member yet, so the route can't take the workspace from their session.
 */
export function inboundInvites(service: MembersService, db: Kysely<Database>): MembersService {
  if (tenancyMode() !== 'multi') return service;
  const lookup = createTenantLookupRepository(db);
  return {
    ...service,
    accept: inWorkspaceOf(
      ([, token]) => lookup.workspaceOfInvite(sha256(token)),
      (session: string, token: string, trail: AuthTrail) => service.accept(session, token, trail),
      // A token found in no workspace, or in two, names neither: refuse it rather than guess.
      () => fail('not_found', 'Invitation is invalid or expired'),
    ),
  };
}
