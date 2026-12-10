import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createAccountTokenRepository } from '@relay/db';
import { accountTokens } from '../../src/services/account-token-service.js';
import type { ApiHarness } from './api-harness.js';

/** A fresh org with one workspace and an open member invite to `email`; returns the link's token. */
export async function inviteTo(h: ApiHarness, email: string): Promise<string> {
  const tag = randomUUID().replaceAll('-', '').slice(0, 12);
  const [org, ws, inv, owner] = [`org_s${tag}`, `ws_s${tag}`, `inv_s${tag}`, `usr_${randomUUID()}`];
  await h.db
    .insertInto('users')
    .values({ id: owner, email: `${tag}@owner.test`, email_verified_at: new Date() })
    .execute();
  await h.db
    .insertInto('organizations')
    .values({ id: org, name: 'Invited Co', slug: `invited-${tag}`, personal: false })
    .execute();
  await h.db
    .insertInto('workspaces')
    .values({ id: ws, org_id: org, name: 'Main', slug: `main-${tag}` })
    .execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: owner, org_id: org, role: 'owner' })
    .execute();
  // No typed table for org_invites: only owner's functions touch it.
  await sql`INSERT INTO org_invites (id, org_id, email, org_role, workspaces, invited_by, expires_at)
            VALUES (${inv}, ${org}, ${email}, 'member',
                    ${JSON.stringify([{ workspace_id: ws, role: 'editor' }])}::jsonb, ${owner},
                    now() + interval '1 day')`.execute(h.db);
  const minted = await accountTokens.issue(createAccountTokenRepository(h.db), {
    purpose: 'invite',
    subject: inv,
    email,
  });
  return minted.token;
}
