import type { JSX } from 'react';
import { formatMicros } from '../app/ai-request-filter.js';

interface Day {
  readonly day: string;
  readonly cost_micros: string;
}

const LABEL = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayLabel = (day: string): string => LABEL.format(Date.parse(`${day}T00:00:00Z`));

/** A round step for three or four gridlines up to `max` dollars: 1, 2 or 5 times a power of ten. */
export function niceStep(max: number): number {
  if (max <= 0) return 1;
  const rough = max / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough);
  return step ?? 10 * power;
}

const LEFT = 44;
const BOTTOM = 18;

/**
 * The window's spend per UTC day as columns, as the app preview charts spend (D-2490): dollar
 * gridlines, the first, middle and last day under the axis, and the dearest day marked. The
 * figure is for the eye; the day table beside it carries every number for assistive tech.
 */
export function SpendDays(props: { days: readonly Day[] }): JSX.Element | null {
  return (
    <>
      {/* Drawn twice, so labels keep their size: a viewBox scales its text with it. */}
      <Columns days={props.days} width={600} className="hidden h-60 sm:block" />
      <Columns days={props.days} width={330} className="h-48 sm:hidden" />
    </>
  );
}

const H = 220;

function Columns(props: {
  days: readonly Day[];
  width: number;
  className: string;
}): JSX.Element | null {
  const { days } = props;
  const W = props.width;
  if (days.length === 0) return null;
  const values = days.map((d) => Number(BigInt(d.cost_micros)) / 1e6);
  const peak = Math.max(...values);
  const step = niceStep(peak);
  const top = Math.max(step, Math.ceil(peak / step) * step);
  const plotW = W - LEFT;
  const plotH = H - BOTTOM - 8;
  const slot = plotW / days.length;
  // Capped, so a one- or two-day window draws columns, not slabs.
  const bar = Math.max(1, Math.min(slot * 0.7, 48));
  const y = (v: number): number => 8 + plotH - (v / top) * plotH;
  const ticks: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);
  const peakAt = values.indexOf(peak);
  const labelled = new Set([0, Math.floor((days.length - 1) / 2), days.length - 1]);
  return (
    <svg
      aria-hidden="true"
      data-spend-days=""
      viewBox={`0 0 ${String(W)} ${String(H)}`}
      className={`w-full overflow-visible font-mono text-[10px] ${props.className}`}
    >
      {ticks.map((v) => (
        <g key={v}>
          <line
            x1={LEFT}
            x2={W}
            y1={y(v)}
            y2={y(v)}
            className="stroke-border"
            vectorEffect="non-scaling-stroke"
          />
          <text x={LEFT - 6} y={y(v) + 3} textAnchor="end" className="fill-fg-muted">
            ${v.toLocaleString('en-US')}
          </text>
        </g>
      ))}
      {values.map((v, i) => {
        const day = days[i];
        if (day === undefined) return null;
        const x = LEFT + i * slot + (slot - bar) / 2;
        return (
          <g key={day.day}>
            <rect
              x={x}
              y={y(v)}
              width={bar}
              height={Math.max(0, 8 + plotH - y(v))}
              className={i === peakAt && peak > 0 ? 'fill-accent' : 'fill-accent/45'}
            >
              <title>{`${dayLabel(day.day)}: ${formatMicros(day.cost_micros)}`}</title>
            </rect>
            {labelled.has(i) && (
              <text
                x={x + bar / 2}
                y={H - 4}
                textAnchor={i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle'}
                className="fill-fg-muted"
              >
                {dayLabel(day.day)}
              </text>
            )}
          </g>
        );
      })}
      {peak > 0 && (
        <text
          x={Math.min(W - 4, Math.max(LEFT + 4, LEFT + peakAt * slot + slot / 2))}
          y={y(peak) - 4}
          textAnchor={peakAt > days.length / 2 ? 'end' : 'start'}
          className="fill-fg"
        >
          {`${dayLabel(days[peakAt]?.day ?? '')}: ${formatMicros(days[peakAt]?.cost_micros ?? '0')}`}
        </text>
      )}
    </svg>
  );
}
