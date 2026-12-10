import type { JSX } from 'react';

/** Each metric keeps its own hue, as in the app preview (D-2285). */
const TONE = {
  ink: 'text-fg',
  success: 'text-success-solid',
  danger: 'text-danger-solid',
  waiting: 'text-status-waiting-approval-dot',
  accent: 'text-accent',
} as const;

/**
 * A KPI tile's trend, as in the app preview (D-2283, D-2285): the range's per-bucket values as
 * a stepped 1.5 px line over an 8% wash, scaled between the range's low and high. Decorative,
 * since the chart and its table carry the same numbers, so it is hidden from screen readers.
 * Fewer than two points draw nothing.
 */
export function Spark(props: {
  values: readonly number[];
  tone?: keyof typeof TONE;
}): JSX.Element | null {
  const { values } = props;
  if (values.length < 2) return null;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const y = (v: number): string => (26 - ((v - min) / (max - min || 1)) * 22).toFixed(1);
  const n = values.length;
  let line = `M0 ${y(values[0] ?? 0)}`;
  values.forEach((v, i) => {
    if (i > 0) line += `V${y(v)}`;
    line += `H${(((i + 1) / n) * 100).toFixed(1)}`;
  });
  return (
    <svg
      data-spark=""
      aria-hidden="true"
      viewBox="0 0 100 28"
      preserveAspectRatio="none"
      className={`mt-1 block h-7 w-full ${TONE[props.tone ?? 'ink']}`}
    >
      <path d={`${line}V28H0Z`} fill="currentColor" opacity={0.08} />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
