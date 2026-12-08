import type { AiEnumValueDays, AiNodeDays } from '@relay/db';

/** The drift rule (REQ-376 part two, D-1812); changing a number here changes every alert. */
export const DRIFT_RULE = {
  /** Ended steps the judged day needs before its rate means anything. */
  minSteps: 20,
  /** Ended steps the 7 days before need. */
  minBaselineSteps: 50,
  /** How far above the week's rate the day must sit, in tenths: 1 is 0.10. */
  minRiseTenths: 1,
  /** And how many times the week's rate. */
  minFactor: 2,
} as const;

export const BASELINE_DAYS = 7;

/** The trouble share: repaired plus schema-failed steps over ended steps. */
export const rateOf = (troubled: number, steps: number): number => troubled / steps;

/** The nodes whose day crosses the rule, in the order read. */
export function driftingNodes(
  nodes: readonly AiNodeDays[],
  rule: typeof DRIFT_RULE = DRIFT_RULE,
): AiNodeDays[] {
  return nodes.filter((n) => {
    if (n.steps < rule.minSteps || n.baselineSteps < rule.minBaselineSteps) return false;
    // Cross-multiplied on whole counts, so a rate exactly on the line never lands a hair under.
    const day = n.troubled * n.baselineSteps;
    const week = n.baselineTroubled * n.steps;
    const both = n.steps * n.baselineSteps;
    return (day - week) * 10 >= both * rule.minRiseTenths && day >= week * rule.minFactor;
  });
}

/** The enum spread rule (D-1930); changing a number here changes every alert. */
export const ENUM_RULE = {
  /** Declared answers of the field the judged day needs. */
  minTotal: 20,
  /** And the 7 days before. */
  minBaselineTotal: 50,
  /** The value's share of the day, in hundredths: 25 is 0.25. */
  minShareHundredths: 25,
  /** How far above the week's share, in hundredths. */
  minRiseHundredths: 20,
  /** And how many times the week's share. */
  minFactor: 3,
} as const;

export interface EnumSpread extends AiEnumValueDays {
  readonly total: number;
  readonly baselineTotal: number;
}

/**
 * The values whose share of their field's declared answers on the judged day crosses the rule,
 * per workflow, node and field, in the order read. Shares are compared cross-multiplied on whole
 * counts, so a share exactly on the line never lands a hair under.
 */
export function spreadingValues(
  rows: readonly AiEnumValueDays[],
  rule: typeof ENUM_RULE = ENUM_RULE,
): EnumSpread[] {
  const key = (r: AiEnumValueDays) => JSON.stringify([r.workflowId, r.nodeId, r.field]);
  const totals = new Map<string, { day: number; base: number }>();
  for (const r of rows) {
    const t = totals.get(key(r)) ?? { day: 0, base: 0 };
    totals.set(key(r), { day: t.day + r.count, base: t.base + r.baselineCount });
  }
  const out: EnumSpread[] = [];
  for (const r of rows) {
    const t = totals.get(key(r));
    if (t === undefined || r.count === 0) continue;
    if (t.day < rule.minTotal || t.base < rule.minBaselineTotal) continue;
    const day = r.count * t.base;
    const week = r.baselineCount * t.day;
    const both = t.day * t.base;
    if (
      r.count * 100 >= t.day * rule.minShareHundredths &&
      (day - week) * 100 >= both * rule.minRiseHundredths &&
      day >= week * rule.minFactor
    )
      out.push({ ...r, total: t.day, baselineTotal: t.base });
  }
  return out;
}
