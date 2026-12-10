import type { JSX, ReactNode } from 'react';

export interface Fact {
  readonly term: string;
  readonly value: ReactNode;
  /** Ids, counts and durations are set in Plex Mono (REQ-302). */
  readonly mono?: boolean;
}

/**
 * A row of small labelled facts under a page header, as in the app preview (D-2161). A plain
 * `<dl>`, so each fact reads as a term and its value, and the row wraps on a narrow screen.
 * Hairline tiles with no shadow: REQ-303 keeps `shadow-card` for step cards and KPI tiles.
 */
export function FactStrip({ facts }: { facts: readonly Fact[] }): JSX.Element {
  return (
    <dl data-fact-strip className="m-0 grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
      {facts.map((fact) => (
        <div
          key={fact.term}
          className="grid content-start gap-1 rounded-control border border-border bg-surface px-3 py-2"
        >
          <dt className="label-caps text-fg-muted">{fact.term}</dt>
          <dd
            className={
              fact.mono === true
                ? 'm-0 min-w-0 font-mono text-sm tabular-nums break-words'
                : 'm-0 min-w-0 text-sm break-words'
            }
          >
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
