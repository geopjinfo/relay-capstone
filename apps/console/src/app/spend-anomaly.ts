import type { AiSpendAnomaly, SpendAnomalyDriver } from '@relay/contract';
import { formatMicros } from './ai-request-filter.js';
import { formatDay } from './ai-forecast.js';

const DRIVERS: Record<SpendAnomalyDriver, string> = {
  more_runs: 'more runs than usual',
  repair_calls: 'more calls per run (repair calls)',
  more_tokens_per_call: 'more tokens per call',
  pricier_model: 'a pricier model answered',
  price_change: 'a price changed',
  unclear: 'no single cause stood out',
};

/** What drove the flag, as the end of a sentence. */
export function driverText(driver: SpendAnomalyDriver): string {
  return DRIVERS[driver];
}

/** The flag's amounts against its usual day, after "subject on day: ". */
export function amountText(a: AiSpendAnomaly): string {
  return a.metric === 'daily_spend'
    ? `spent ${formatMicros(a.value_micros)} against a usual ${formatMicros(a.median_micros)} a day`
    : `cost ${formatMicros(a.value_micros)} a run against a usual ${formatMicros(a.median_micros)}`;
}

/**
 * A person for the user id the api stores as `acknowledged_by`: "you", a member's email from the
 * roster when the reader may see it, else "another member". Never the raw id.
 */
export function memberName(
  id: string,
  me: string | null,
  roster: ReadonlyMap<string, string>,
): string {
  if (id === me) return 'you';
  return roster.get(id) ?? 'another member';
}

/** `memberName` at the start of a sentence: "You", "Another member", but an email as it is. */
export function sentenceName(name: string): string {
  return name === 'you' || name === 'another member'
    ? `${name.charAt(0).toUpperCase()}${name.slice(1)}`
    : name;
}

/** Who acknowledged it and when, or null while it's open. */
export function acknowledgedText(a: AiSpendAnomaly, nameOf: (id: string) => string): string | null {
  if (a.acknowledged_at === null) return null;
  const day = formatDay(a.acknowledged_at.slice(0, 10));
  return a.acknowledged_by === null
    ? `Acknowledged on ${day}.`
    : `Acknowledged by ${nameOf(a.acknowledged_by)} on ${day}.`;
}

/** Open flags, in the order the api sent them (open first, newest day, highest score). */
export function openAnomalies(anomalies: readonly AiSpendAnomaly[]): AiSpendAnomaly[] {
  return anomalies.filter((a) => a.acknowledged_at === null);
}
