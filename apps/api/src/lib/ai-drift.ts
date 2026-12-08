import type { AiNodeDays } from '@relay/db';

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
