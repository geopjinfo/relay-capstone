import type { JSX } from 'react';
import type { AiInsights } from '@relay/contract';
import {
  changeText,
  suggestionHref,
  suggestionLinkText,
  suggestionText,
  weekText,
} from '../app/ai-insights.js';
import { formatMicros } from '../app/ai-request-filter.js';
import { Button } from '../components/button.js';
import { Loading } from '../components/loading.js';
import { useAiInsightDigests, useAiInsights } from '../hooks/use-ai-spend.js';

/** A failed read is a hint gone missing: a line and a retry for that part, no alert. */
function Unavailable(props: { what: string; retry: string; onRetry: () => void }): JSX.Element {
  return (
    <p className="m-0 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
      {props.what} couldn&apos;t load.
      <Button variant="secondary" onClick={props.onRetry}>
        {props.retry}
      </Button>
    </p>
  );
}

function Suggestions(props: { suggestions: AiInsights['suggestions'] }): JSX.Element {
  if (props.suggestions.length === 0)
    return <p className="m-0 text-sm">No suggestions for last week.</p>;
  return (
    <ul className="m-0 grid gap-1 pl-5 text-sm" aria-label="Suggestions for last week">
      {props.suggestions.map((s, i) => {
        const href = suggestionHref(s);
        return (
          <li key={`${s.kind}:${String(i)}`}>
            {suggestionText(s)}
            {href === null ? null : (
              <>
                {' '}
                <a href={href}>{suggestionLinkText(s)}</a>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function LastWeek(): JSX.Element {
  const q = useAiInsights();
  if (q.isPending) return <Loading />;
  if (q.isError)
    return (
      <Unavailable
        what="Last week's insights"
        retry="Retry last week"
        onRetry={() => void q.refetch()}
      />
    );
  const i = q.data;
  return (
    <>
      <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2">
        <div className="grid content-start gap-1 rounded-control border border-border bg-surface p-3">
          <dt className="text-sm text-fg-muted">Spent {weekText(i.from, i.to)}</dt>
          <dd className="m-0 text-2xl font-medium tabular-nums">{formatMicros(i.week_micros)}</dd>
          <dd className="m-0 text-xs text-fg-muted">
            {changeText(i.change_pct, i.prior_week_micros)}
          </dd>
        </div>
      </dl>
      <p className="m-0 max-w-prose text-sm">{i.summary.text}</p>
      <Suggestions suggestions={i.suggestions} />
    </>
  );
}

function PastWeeks(): JSX.Element {
  const q = useAiInsightDigests();
  let body: JSX.Element;
  if (q.isPending) body = <Loading />;
  else if (q.isError)
    body = (
      <Unavailable what="Past weeks" retry="Retry past weeks" onRetry={() => void q.refetch()} />
    );
  else if (q.data.digests.length === 0)
    body = (
      <p className="m-0 text-sm text-fg-muted">
        No weekly digest yet. The first comes after a whole week, Monday to Sunday in UTC.
      </p>
    );
  else
    body = (
      <div className="overflow-x-auto">
        <table role="table">
          <caption className="text-left label-caps text-fg-muted">
            Weekly digests, newest first
          </caption>
          <thead role="rowgroup">
            <tr role="row">
              {['Week', 'Spent', 'Against the week before', 'Suggestions'].map((h) => (
                <th key={h} role="columnheader" scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {q.data.digests.map((d) => (
              <tr role="row" key={d.id}>
                <td role="cell">{weekText(d.from, d.to)}</td>
                <td role="cell" className="tabular-nums">
                  {formatMicros(d.insights.week_micros)}
                </td>
                <td role="cell" className="tabular-nums">
                  {d.insights.change_pct === null
                    ? 'No spend before'
                    : `${d.insights.change_pct > 0 ? '+' : ''}${String(d.insights.change_pct)}%`}
                </td>
                <td role="cell" className="tabular-nums">
                  {String(d.insights.suggestions.length)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return (
    <section aria-labelledby="ai-past-weeks-title" className="grid content-start gap-2">
      <h2 id="ai-past-weeks-title" className="m-0 text-base">
        Past weeks, UTC
      </h2>
      {body}
    </section>
  );
}

/**
 * The usage page's insights (REQ-599 part four): last week's spend, its summary and suggestions,
 * and the stored weekly digests. It reads only; each suggestion links to where its setting lives.
 */
export function SpendInsights(): JSX.Element {
  return (
    <>
      <section aria-labelledby="ai-insights-title" className="grid content-start gap-2">
        <h2 id="ai-insights-title" className="m-0 text-base">
          Last week, UTC
        </h2>
        <LastWeek />
      </section>
      <PastWeeks />
    </>
  );
}
