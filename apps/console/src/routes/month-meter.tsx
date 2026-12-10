import { useId, type JSX } from 'react';
import type { AiSpendForecast } from '@relay/contract';
import { formatDay } from '../app/ai-forecast.js';
import { formatMicros } from '../app/ai-request-filter.js';

/** Where each mark sits on the month meter, as a percentage of its width. */
export interface MeterGeometry {
  spent: number;
  /** The projected month-end total, or null without enough history. */
  projected: number | null;
  low: number | null;
  high: number | null;
  /** The workspace budget, or null when there is none. */
  budget: number | null;
  /** The spend or the projection reaches the budget; equal counts, as it does for the api. */
  over: boolean;
}

const pct = (part: bigint, whole: bigint): number =>
  whole === 0n ? 0 : Math.min(100, Number((part * 10_000n) / whole) / 100);

/**
 * The month on one scale: spent so far, the projection beyond it with its likely range, and the
 * workspace budget. The scale runs to the largest of them plus a tenth, so no mark sits on the
 * edge. Null when there is nothing to draw yet.
 */
export function meterGeometry(f: AiSpendForecast): MeterGeometry | null {
  const t = f.total;
  const spent = BigInt(t.month_to_date_micros);
  const projected = t.projected_micros === null ? null : BigInt(t.projected_micros);
  const low = t.low_micros === null ? null : BigInt(t.low_micros);
  const high = t.high_micros === null ? null : BigInt(t.high_micros);
  const ws = f.budgets.find((b) => b.scope === 'workspace');
  const budget = ws === undefined ? null : BigInt(ws.limit_micros);
  let top = spent;
  for (const v of [projected, high, budget]) if (v !== null && v > top) top = v;
  if (top === 0n) return null;
  const scale = top + top / 10n;
  const reach = projected !== null && projected > spent ? projected : spent;
  return {
    spent: pct(spent, scale),
    projected: projected === null ? null : pct(projected, scale),
    low: low === null ? null : pct(low, scale),
    high: high === null ? null : pct(high, scale),
    budget: budget === null ? null : pct(budget, scale),
    over: budget !== null && reach >= budget,
  };
}

/** One sentence that says what the meter draws, for assistive tech and as its caption. */
export function meterText(f: AiSpendForecast): string {
  const t = f.total;
  const ws = f.budgets.find((b) => b.scope === 'workspace');
  const parts = [`${formatMicros(t.month_to_date_micros)} spent so far`];
  if (t.projected_micros !== null) {
    parts.push(`${formatMicros(t.projected_micros)} projected by ${formatDay(f.month_end)}`);
  }
  if (ws !== undefined) parts.push(`against a ${formatMicros(ws.limit_micros)} budget`);
  const line = `${parts.join(', ')}.`;
  if (ws === undefined) return line;
  // Colour and the pulse say it to the eye; the words have to say it too (motion may be cut).
  const limit = BigInt(ws.limit_micros);
  if (BigInt(t.month_to_date_micros) >= limit) return `${line} Budget reached.`;
  if (t.projected_micros !== null && BigInt(t.projected_micros) >= limit) {
    return `${line} Projected to reach the budget.`;
  }
  return line;
}

/**
 * The usage page's month meter (AUDIT AI usage, D-2271): spent so far grows in, the projection
 * and its range fade in after it, and the budget rule pulses once when the projection crosses
 * it. All three are CSS that `motion-cut` turns off; the numbers are in the totals beside it.
 */
export function MonthMeter(props: { forecast: AiSpendForecast }): JSX.Element | null {
  const captionId = useId();
  const g = meterGeometry(props.forecast);
  if (g === null) return null;
  const text = meterText(props.forecast);
  return (
    <figure className="m-0 grid gap-1" data-month-meter="">
      <svg
        role="img"
        aria-labelledby={captionId}
        className="block h-6 w-full"
        viewBox="0 0 100 24"
        preserveAspectRatio="none"
      >
        <rect x="0" y="8" width="100" height="8" className="fill-subtle" />
        {g.projected !== null && g.projected > g.spent && (
          <g className="meter-later" data-meter="projected">
            <rect
              x={g.spent}
              y="8"
              width={g.projected - g.spent}
              height="8"
              className="fill-chart-other"
              opacity="0.35"
            />
          </g>
        )}
        {g.low !== null && g.high !== null && (
          <line
            x1={g.low}
            x2={g.high}
            y1="20"
            y2="20"
            className="meter-later stroke-fg-muted"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
            data-meter="range"
          />
        )}
        <rect
          x="0"
          y="8"
          width={g.spent}
          height="8"
          className="meter-grow fill-chart-other"
          data-meter="spent"
        />
        {g.budget !== null && (
          <line
            x1={g.budget}
            x2={g.budget}
            y1="2"
            y2="22"
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
            data-meter="budget"
            className={g.over ? 'meter-pulse stroke-danger-solid' : 'stroke-fg'}
          />
        )}
      </svg>
      <figcaption id={captionId} className="text-xs text-fg-muted">
        {text}
      </figcaption>
    </figure>
  );
}
