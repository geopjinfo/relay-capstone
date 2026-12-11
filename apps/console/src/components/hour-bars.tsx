import type { JSX } from 'react';
import type { HourlyRuns } from '../app/hourly-runs.js';

// Bars keep a floor so an hour with one run still shows beside a busy one.
const FLOOR = 0.12;

/**
 * A workflow's runs per hour as the app preview's bar strip (D-2363): one bar per hour, height
 * by runs, an hour with a failed run in the danger ink. Hidden from assistive tech: the cell
 * beside it says the totals in words.
 */
export function HourBars(props: { hours: HourlyRuns }): JSX.Element {
  const { total, failed } = props.hours;
  const peak = Math.max(1, ...total);
  const n = total.length;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox={`0 0 ${String(n * 3)} 16`}
      preserveAspectRatio="none"
      className="h-4 w-16 shrink-0"
      data-hour-bars=""
    >
      {total.map((runs, i) => {
        const h = runs === 0 ? 1 : 16 * Math.max(FLOOR, runs / peak);
        return (
          <rect
            key={i}
            x={i * 3}
            y={16 - h}
            width={2}
            height={h}
            className={
              (failed[i] ?? 0) > 0
                ? 'fill-danger-solid'
                : runs === 0
                  ? 'fill-border'
                  : 'fill-fg-subtle'
            }
          />
        );
      })}
    </svg>
  );
}
