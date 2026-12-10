import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export interface ProvisionOrgInput {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly planKey: string;
  /** Stored as given; the caller parses them with the plan schema first. */
  readonly limits: Readonly<Record<string, unknown>>;
  readonly limitsOverride: Readonly<Record<string, unknown>> | null;
}

export interface ProvisionOrgResult {
  readonly org: 'created' | 'existing';
  readonly workspace: 'created' | 'existing';
  readonly plan: 'created' | 'existing';
}

/**
 * An operator's org with one workspace and a plan (REQ-719), each inserted only when absent, in
 * one transaction, through the owner's login. A plan already there keeps its limits and override,
 * so an operator's later change survives a second run. A workspace id another org holds throws.
 */
export async function provisionOrg(
  db: Kysely<Database>,
  input: ProvisionOrgInput,
): Promise<ProvisionOrgResult> {
  return db.transaction().execute(async (trx) => {
    const org = await trx
      .insertInto('organizations')
      .values({ id: input.orgId, name: input.name })
      .onConflict((oc) => oc.column('id').doNothing())
      .returning('id')
      .executeTakeFirst();
    const workspace = await trx
      .insertInto('workspaces')
      .values({ id: input.workspaceId, org_id: input.orgId, name: input.name })
      .onConflict((oc) => oc.column('id').doNothing())
      .returning('id')
      .executeTakeFirst();
    const holder = await trx
      .selectFrom('workspaces')
      .select('org_id')
      .where('id', '=', input.workspaceId)
      .executeTakeFirstOrThrow();
    if (holder.org_id !== input.orgId)
      throw new Error(
        `workspace ${input.workspaceId} belongs to ${holder.org_id}, not ${input.orgId}`,
      );
    const override = input.limitsOverride === null ? null : JSON.stringify(input.limitsOverride);
    const plan = await trx
      .insertInto('org_plans')
      .values({
        org_id: input.orgId,
        plan_key: input.planKey,
        limits: JSON.stringify(input.limits),
        limits_override: sql`${override}::jsonb`,
      })
      .onConflict((oc) => oc.column('org_id').doNothing())
      .returning('org_id')
      .executeTakeFirst();
    return {
      org: org === undefined ? 'existing' : 'created',
      workspace: workspace === undefined ? 'existing' : 'created',
      plan: plan === undefined ? 'existing' : 'created',
    };
  });
}

/** The org a workspace belongs to, or null when there is no such workspace; the owner's login. */
export async function orgOfWorkspace(
  db: Kysely<Database>,
  workspaceId: string,
): Promise<string | null> {
  const row = await db
    .selectFrom('workspaces')
    .select('org_id')
    .where('id', '=', workspaceId)
    .executeTakeFirst();
  return row?.org_id ?? null;
}
