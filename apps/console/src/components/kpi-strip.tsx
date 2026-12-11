import type { JSX, ReactNode } from 'react';

/**
 * A row of KPI tiles joined into one framed strip, as the app preview draws every page's key
 * numbers (D-2283, D-2490). A `<dl>`: each tile is a term and its value. Tiles wrap to more
 * rows on a narrow screen.
 */
export function KpiStrip(props: { label?: string; children: ReactNode }): JSX.Element {
  return (
    <dl
      data-kpi-strip=""
      aria-label={props.label}
      className="m-0 grid grid-cols-[repeat(auto-fit,minmax(10.5rem,1fr))] overflow-hidden rounded-control border border-border bg-surface shadow-card"
    >
      {props.children}
    </dl>
  );
}

/** One tile of a `KpiStrip`: the label, the number in mono, then any detail line and trend. */
export function Kpi(props: {
  label: string;
  children: ReactNode;
  /** A short muted line under the number: a range, a rate, a "vs" line. */
  detail?: ReactNode;
  /** A `Spark` or a meter, under everything else. */
  spark?: ReactNode;
}): JSX.Element {
  return (
    // Joined tiles: each draws its top and left hairline and sits a pixel up and left, so the
    // strip's own border hides the outer ones whichever way the row wraps.
    <div className="-mt-px -ml-px grid content-start gap-1 border-t border-l border-border px-4 pt-3.5 pb-3">
      <dt className="label-caps text-fg-muted">{props.label}</dt>
      <dd className="m-0 font-mono text-2xl font-medium tabular-nums break-words">
        {props.children}
      </dd>
      {props.detail !== undefined && (
        <dd className="m-0 font-mono text-xs text-fg-muted">{props.detail}</dd>
      )}
      {props.spark !== undefined && <dd className="m-0">{props.spark}</dd>}
    </div>
  );
}
