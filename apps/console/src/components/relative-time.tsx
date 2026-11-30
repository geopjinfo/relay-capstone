import type { JSX } from 'react';

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
const ABSOLUTE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

const STEPS: [limit: number, unit: Intl.RelativeTimeFormatUnit, size: number][] = [
  [60, 'second', 1],
  [3_600, 'minute', 60],
  [86_400, 'hour', 3_600],
  [604_800, 'day', 86_400],
  [2_629_800, 'week', 604_800],
  [31_557_600, 'month', 2_629_800],
  [Infinity, 'year', 31_557_600],
];

/** "5 min. ago", "in 2 hr." or "now": the largest unit that fits, rounded toward zero. */
export function formatRelative(value: Date, now: number): string {
  const seconds = (value.getTime() - now) / 1000;
  if (!Number.isFinite(seconds)) return Number.isNaN(value.getTime()) ? '' : ABSOLUTE.format(value);
  const abs = Math.abs(seconds);
  if (abs < 10) return RELATIVE.format(0, 'second');
  for (const [limit, unit, size] of STEPS) {
    if (abs < limit) return RELATIVE.format(Math.trunc(seconds / size), unit);
  }
  return ABSOLUTE.format(value);
}

/**
 * A time as "how long ago" (REQ-242). The exact local time follows for screen readers, the UTC
 * value is the `dateTime` and the hover title, so nothing is only approximate (REQ-081).
 * `now` comes from the caller, usually the query's `dataUpdatedAt`, so render stays pure and
 * the text moves on with each poll.
 */
export function RelativeTime(props: {
  value: string | null;
  now: number;
  empty?: string;
}): JSX.Element {
  if (props.value === null) return <>{props.empty ?? 'not yet'}</>;
  const date = new Date(props.value);
  if (Number.isNaN(date.getTime())) return <>{props.value}</>;
  return (
    <time dateTime={props.value} title={`${ABSOLUTE.format(date)} (${date.toISOString()})`}>
      {formatRelative(date, props.now)}
      <span className="visually-hidden">, {ABSOLUTE.format(date)}</span>
    </time>
  );
}
