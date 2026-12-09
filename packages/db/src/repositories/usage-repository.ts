import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../schema/tables.js';

export const USAGE_METERS = ['runs', 'steps', 'ai_spend_micros'] as const;
export type UsageMeter = (typeof USAGE_METERS)[number];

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
