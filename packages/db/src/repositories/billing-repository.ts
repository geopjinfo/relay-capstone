import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../schema/tables.js';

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
