import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

export const BILLING_STATUSES = ['none', 'active', 'past_due', 'canceled'] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];

export const BILLING_OUTCOMES = [
  'applied',
  'duplicate',
  'stale',
  'superseded',
  'mismatch',
  'unknown_org',
] as const;
export type BillingOutcome = (typeof BILLING_OUTCOMES)[number];

export interface BillingEvent {
  readonly eventId: string;
  readonly type: string;
  /** Stripe's `created` time for the event. */
  readonly created: Date;
  readonly orgId: string;
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly status: BillingStatus;
  /** Null leaves the org's plan as it is. */
  readonly plan: {
    readonly key: string;
    readonly limits: Readonly<Record<string, unknown>>;
  } | null;
}

/** Applies verified Stripe subscription events (REQ-771); unscoped, since Stripe names the org. */
export interface BillingRepository {
  apply(event: BillingEvent): Promise<BillingOutcome>;
}

export function createBillingRepository(db: Kysely<Database>): BillingRepository {
  return {
    async apply(e) {
      const res = await sql`
        SELECT relay_billing_apply(${e.eventId}, ${e.type}, ${e.created}, ${e.orgId},
          ${e.customerId}, ${e.subscriptionId}, ${e.status}, ${e.plan?.key ?? null},
          ${e.plan === null ? null : JSON.stringify(e.plan.limits)}::jsonb) AS outcome`.execute(db);
      return z.object({ outcome: z.enum(BILLING_OUTCOMES) }).parse(res.rows[0]).outcome;
    },
  };
}

/** Dunning for the org that owns the scope's workspace (REQ-773). */
export interface BillingHoldRepository {
  /** When the org's failing payment streak began, once it has outlasted `graceDays`; else null. */
  readOnlySince(graceDays: number): Promise<Date | null>;
}

export function createBillingHoldRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): BillingHoldRepository {
  return {
    async readOnlySince(graceDays) {
      // The database clock decides, so replicas with drifting clocks agree on the cut-over.
      const row = await db
        .selectFrom('org_billing as b')
        .innerJoin('workspaces as w', 'w.org_id', 'b.org_id')
        .select('b.past_due_since')
        .where('w.id', '=', scope.workspaceId)
        .where('b.status', '=', 'past_due')
        .where(sql<boolean>`b.past_due_since <= now() - make_interval(days => ${graceDays})`)
        .executeTakeFirst();
      return row?.past_due_since ?? null;
    },
  };
}

/** The scope's org and what Stripe has told Relay about it (REQ-771). */
export interface BillingAccount {
  readonly orgId: string;
  readonly customerId: string | null;
  /** The subscription Stripe last reported for the org, live or not. */
  readonly subscriptionId: string | null;
  readonly status: BillingStatus;
  readonly pastDueSince: Date | null;
}

export interface BillingAccountRepository {
  /** The org of the scope's workspace; `none` with no customer until Stripe has reported one. */
  current(): Promise<BillingAccount>;
}

export function createBillingAccountRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): BillingAccountRepository {
  return {
    async current() {
      const row = await db
        .selectFrom('workspaces as w')
        .leftJoin('org_billing as b', 'b.org_id', 'w.org_id')
        .select([
          'w.org_id',
          'b.stripe_customer_id',
          'b.stripe_subscription_id',
          'b.status',
          'b.past_due_since',
        ])
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      if (row === undefined) throw new Error(`workspace ${scope.workspaceId} is not readable`);
      return {
        orgId: row.org_id,
        customerId: row.stripe_customer_id,
        subscriptionId: row.stripe_subscription_id,
        status: row.status ?? 'none',
        pastDueSince: row.past_due_since,
      };
    },
  };
}
