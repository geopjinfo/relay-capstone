import type { JSX, ReactNode } from 'react';

export interface Fact {
  readonly term: string;
  readonly value: ReactNode;
  /** Ids, counts and durations are set in Plex Mono (REQ-302). */
  readonly mono?: boolean;
}

/** One labelled fact as a hairline tile; a `<dt>`/`<dd>` pair for a fact-strip `<dl>`. */
export function FactTile(props: Fact): JSX.Element {
  return (
    <div className="grid content-start gap-1 rounded-control border border-border bg-surface px-3 py-2">
      <dt className="label-caps text-fg-muted">{props.term}</dt>
      <dd
        className={
          props.mono === true
            ? 'm-0 min-w-0 font-mono text-sm tabular-nums break-words'
            : 'm-0 min-w-0 text-sm break-words'
        }
      >
        {props.value}
      </dd>
    </div>
  );
}

/**
 * A row of small labelled facts under a page header, as in the app preview (D-2161). A plain
 * `<dl>`, so each fact reads as a term and its value, and the row wraps on a narrow screen.
 * Hairline tiles with no shadow: REQ-303 keeps `shadow-card` for step cards and KPI tiles.
 * Facts that load on their own (a hook per fact) go in `children` as `FactTile`s.
 */
export function FactStrip(props: { facts: readonly Fact[]; children?: ReactNode }): JSX.Element {
  return (
    <dl data-fact-strip className="m-0 grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
      {props.facts.map((fact) => (
        <FactTile key={fact.term} {...fact} />
      ))}
      {props.children}
    </dl>
  );
}
