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

/** Who acknowledged it and when, or null while it's open. */
export function acknowledgedText(a: AiSpendAnomaly): string | null {
  if (a.acknowledged_at === null) return null;
  const day = formatDay(a.acknowledged_at.slice(0, 10));
  return a.acknowledged_by === null
    ? `Acknowledged on ${day}.`
    : `Acknowledged by ${a.acknowledged_by} on ${day}.`;
}

/** Open flags, in the order the api sent them (open first, newest day, highest score). */
export function openAnomalies(anomalies: readonly AiSpendAnomaly[]): AiSpendAnomaly[] {
  return anomalies.filter((a) => a.acknowledged_at === null);
}
