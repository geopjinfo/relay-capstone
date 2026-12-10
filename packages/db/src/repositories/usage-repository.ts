import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../schema/tables.js';

export const USAGE_METERS = [
  'runs',
  'steps',
  'ai_spend_micros',
  // The part of ai_spend_micros a tenant ran on the operator's model key (REQ-754).
  'ai_operator_spend_micros',
] as const;
export type UsageMeter = (typeof USAGE_METERS)[number];
/** The meters Stripe can be sent (REQ-772); operator-key spend is not billed to the org (D-2187). */
export const STRIPE_USAGE_METERS = ['runs', 'steps', 'ai_spend_micros'] as const;
export type StripeUsageMeter = (typeof STRIPE_USAGE_METERS)[number];

/** A UTC calendar day, `YYYY-MM-DD`. */
export const usageDay = z.iso.date();

const recountRow = z.object({
  org_id: z.string(),
  meter: z.enum(USAGE_METERS),
  // bigint comes back as text from pg; a counter never passes 2^53.
  stored: z.coerce.number().int(),
  recounted: z.coerce.number().int(),
});

export interface UsageDrift {
  readonly orgId: string;
  readonly meter: UsageMeter;
  readonly stored: number;
  readonly recounted: number;
}

/**
 * Daily usage counters per org (REQ-751), across every workspace. The api's rollup job is the only
 * caller; it runs outside any request and any checkpoint transaction.
 */
export interface UsageRepository {
  /** Counts one UTC day into the daily counters; the rows written. */
  rollupDay(day: string): Promise<number>;
  /** Orgs and meters whose stored count for the day differs from a fresh count of source rows. */
  recountDay(day: string): Promise<readonly UsageDrift[]>;
}

export function createUsageRepository(db: Kysely<Database>): UsageRepository {
  return {
    async rollupDay(day) {
      const d = usageDay.parse(day);
      const res = await sql<{ written: number }>`
        SELECT relay_usage_rollup(${d}::date) AS written`.execute(db);
      return z.object({ written: z.number().int() }).parse(res.rows[0]).written;
    },
    async recountDay(day) {
      const d = usageDay.parse(day);
      const res = await sql`
        SELECT org_id, meter, stored, recounted FROM relay_usage_recount(${d}::date)`.execute(db);
      return res.rows.map((raw) => {
        const r = recountRow.parse(raw);
        return { orgId: r.org_id, meter: r.meter, stored: r.stored, recounted: r.recounted };
      });
    },
  };
}

/** A closed daily counter of an org that is a Stripe customer, not yet reported (REQ-772). */
export interface PendingMeterReport {
  readonly orgId: string;
  readonly day: string;
  readonly meter: StripeUsageMeter;
  readonly value: number;
  readonly customerId: string;
}

const pendingRow = z.object({
  org_id: z.string(),
  // Read as text: pg parses a date to local midnight, which shifts it off UTC.
  day: usageDay,
  meter: z.enum(STRIPE_USAGE_METERS),
  value: z.coerce.number().int().nonnegative(),
  customer_id: z.string(),
});

/** Which closed counters Stripe has taken (REQ-772); only the api's report job calls it. */
export interface MeterReportRepository {
  /**
   * Up to `limit` (at most 1000) unreported closed counters of `meters` from `since` on, in
   * (day, org, meter) order, after `after` when given.
   */
  pending(
    since: string,
    meters: readonly StripeUsageMeter[],
    limit: number,
    after?: Pick<PendingMeterReport, 'day' | 'orgId' | 'meter'>,
  ): Promise<readonly PendingMeterReport[]>;
  /** Records that Stripe took one; false when another replica recorded it first. */
  reported(r: PendingMeterReport): Promise<boolean>;
}

export function createMeterReportRepository(db: Kysely<Database>): MeterReportRepository {
  return {
    async pending(since, meters, limit, after) {
      const d = usageDay.parse(since);
      const afterDay = after === undefined ? null : usageDay.parse(after.day);
      const res = await sql`
        SELECT org_id, day::text AS day, meter, value, customer_id
          FROM relay_meter_pending(${d}::date, ${[...meters]}::text[], ${limit},
            ${afterDay}::date, ${after?.orgId ?? null}, ${after?.meter ?? null})`.execute(db);
      return res.rows.map((raw) => {
        const r = pendingRow.parse(raw);
        return {
          orgId: r.org_id,
          day: r.day,
          meter: r.meter,
          value: r.value,
          customerId: r.customer_id,
        };
      });
    },
    async reported(r) {
      const res = await sql`
        SELECT relay_meter_reported(${r.orgId}, ${usageDay.parse(r.day)}::date, ${r.meter},
          ${r.value}, ${r.customerId}) AS recorded`.execute(db);
      return z.object({ recorded: z.boolean() }).parse(res.rows[0]).recorded;
    },
  };
}
