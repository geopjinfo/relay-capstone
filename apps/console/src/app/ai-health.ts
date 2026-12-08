import type { AiHealthDrift, AiHealthNode } from '@relay/contract';
import { formatRate } from './workflow-stats.js';

/** A count with its share of the node's ended steps: "92% (46)", or "0" when none. */
export function share(count: number, steps: number): string {
  return count === 0 ? '0' : `${formatRate(count / steps)} (${String(count)})`;
}

/** An enum value as written in the schema: a string without its quotes, anything else as JSON. */
export function enumLabel(json: string): string {
  try {
    const v: unknown = JSON.parse(json);
    return typeof v === 'string' ? v : json;
  } catch {
    return json;
  }
}

/** "refund_request 12, complaint 3, question 30, other 1" for one enum field. */
export function spreadText(e: AiHealthNode['enums'][number]): string {
  const parts = e.values.map((v) => `${enumLabel(v.value)} ${String(v.count)}`);
  if (e.other > 0) parts.push(`other ${String(e.other)}`);
  return parts.join(', ');
}

/** "Drifted on 2026-12-07: 30% repaired or off-schema, against 10% the week before". */
export function driftText(d: AiHealthDrift): string {
  return `Drifted on ${d.day}: ${formatRate(d.rate)} repaired or off-schema, against ${formatRate(d.baseline_rate)} the week before`;
}
