import type { JSX } from 'react';

/**
 * A KPI tile's trend line, as in the app preview (D-2283): the range's per-bucket counts as one
 * 2 px stroke under the number. Decorative, since the chart and its table carry the same
 * numbers, so it is hidden from screen readers. Fewer than two points draw nothing.
 */
export function Spark(props: {
  values: readonly number[];
  tone?: 'muted' | 'danger';
}): JSX.Element | null {
  const { values } = props;
  if (values.length < 2) return null;
  const max = Math.max(1, ...values);
  const step = 100 / (values.length - 1);
  // A 100 x 28 box stretched to the tile; the 2 px inset keeps the stroke off the edges.
  const points = values
    .map((v, i) => `${(i * step).toFixed(2)},${(26 - (v / max) * 24).toFixed(2)}`)
    .join(' ');
  return (
    <svg
      data-spark=""
      aria-hidden="true"
      viewBox="0 0 100 28"
      preserveAspectRatio="none"
      className={`mt-1 block h-7 w-full ${props.tone === 'danger' ? 'text-danger-text' : 'text-fg-muted'}`}
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
