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
import { EmptyState } from '../components/empty-state.js';
import { Kpi, KpiStrip } from '../components/kpi-strip.js';
import { Loading } from '../components/loading.js';
import { Panel, PANEL_LIST, PANEL_PAD, PANEL_ROW } from '../components/panel.js';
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
    return <EmptyState compact title="No suggestions for last week." />;
  return (
    <ul className={`${PANEL_LIST} text-sm`} aria-label="Suggestions for last week">
      {props.suggestions.map((s, i) => {
        const href = suggestionHref(s);
        return (
          <li key={`${s.kind}:${String(i)}`} className={PANEL_ROW}>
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
  if (q.isPending)
    return (
      <div className={PANEL_PAD}>
        <Loading />
      </div>
    );
  if (q.isError)
    return (
      <div className={PANEL_PAD}>
        <Unavailable
          what="Last week's insights"
          retry="Retry last week"
          onRetry={() => void q.refetch()}
        />
      </div>
    );
  const i = q.data;
  return (
    <>
      <div className={`grid gap-3 ${PANEL_PAD}`}>
        <KpiStrip>
          <Kpi
            label={`Spent ${weekText(i.from, i.to)}`}
            detail={changeText(i.change_pct, i.prior_week_micros)}
          >
            {formatMicros(i.week_micros)}
          </Kpi>
        </KpiStrip>
        <p className="m-0 max-w-prose text-sm">{i.summary.text}</p>
      </div>
      <div className="border-t border-border">
        <Suggestions suggestions={i.suggestions} />
      </div>
    </>
  );
}

function PastWeeks(): JSX.Element {
  const q = useAiInsightDigests();
  let body: JSX.Element;
  if (q.isPending)
    body = (
      <div className={PANEL_PAD}>
        <Loading />
      </div>
    );
  else if (q.isError)
    body = (
      <div className={PANEL_PAD}>
        <Unavailable what="Past weeks" retry="Retry past weeks" onRetry={() => void q.refetch()} />
      </div>
    );
  else if (q.data.digests.length === 0)
    body = (
      <p className={`m-0 text-sm text-fg-muted ${PANEL_PAD}`}>
        No weekly digest yet. The first comes after a whole week, Monday to Sunday in UTC.
      </p>
    );
  else
    body = (
      <div className="overflow-x-auto">
        <table role="table" className="w-full">
          <caption className="visually-hidden">Weekly digests, newest first</caption>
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
    <Panel titleId="ai-past-weeks-title" title="Past weeks, UTC" flush>
      {body}
    </Panel>
  );
}

/**
 * The usage page's insights (REQ-599 part four): last week's spend, its summary and suggestions,
 * and the stored weekly digests. It reads only; each suggestion links to where its setting lives.
 */
export function SpendInsights(): JSX.Element {
  return (
    <div className="grid min-w-0 content-start gap-4">
      <Panel titleId="ai-insights-title" title="Last week, UTC" flush>
        <LastWeek />
      </Panel>
      <PastWeeks />
    </div>
  );
}
