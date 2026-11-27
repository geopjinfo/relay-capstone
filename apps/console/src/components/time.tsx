import type { JSX } from 'react';

const LOCAL = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

/** Local time on screen, the wire's UTC value on hover and in `dateTime` (REQ-081). */
export function Time(props: { value: string | null; empty?: string }): JSX.Element {
  if (props.value === null) return <>{props.empty ?? 'not yet'}</>;
  const date = new Date(props.value);
  if (Number.isNaN(date.getTime())) return <>{props.value}</>;
  return (
    <time dateTime={props.value} title={`${props.value} (UTC)`}>
      {LOCAL.format(date)}
    </time>
  );
}

/** Wire durations are whole milliseconds (REQ-081). */
export function formatDuration(ms: number | null): string {
  if (ms === null) return 'not finished';
  if (ms < 1000) return `${String(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${String(minutes)} min ${String(seconds)} s`;
}
