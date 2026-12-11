import type { JSX } from 'react';
import type { AiSpendForecast } from '@relay/contract';
import {
  bandText,
  budgetConsequenceText,
  budgetName,
  budgetOutlookText,
  budgetsByUrgency,
  formatDay,
  methodText,
} from '../app/ai-forecast.js';
import { formatMicros } from '../app/ai-request-filter.js';
import { hrefFor } from '../app/router.js';
import { Button } from '../components/button.js';
import { Loading } from '../components/loading.js';
import { useAiSpendForecast } from '../hooks/use-ai-spend.js';
import { MonthMeter } from './month-meter.js';

/** How many workflows and models each forecast table lists. */
export const FORECAST_ROWS = 10;

type Series = AiSpendForecast['total'];

const projectedText = (f: Series): string =>
  f.projected_micros === null ? 'Not enough history' : formatMicros(f.projected_micros);

/** A failed read is a hint gone missing, not an outage: a line and a retry, no alert. */
function Unavailable(props: { onRetry: () => void }): JSX.Element {
  return (
    <p className="m-0 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
      The month&apos;s forecast couldn&apos;t load.
      <Button variant="secondary" onClick={props.onRetry}>
        Retry the forecast
      </Button>
    </p>
  );
}

function Totals(props: { forecast: AiSpendForecast }): JSX.Element {
  const { forecast } = props;
  const band = bandText(forecast.total);
  return (
    <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2">
      <div className="grid content-start gap-1 rounded-control border border-border bg-surface p-3">
        <dt className="text-sm text-fg-muted">Spent this month</dt>
        <dd className="m-0 text-2xl font-medium tabular-nums">
          {formatMicros(forecast.total.month_to_date_micros)}
        </dd>
      </div>
      <div className="grid content-start gap-1 rounded-control border border-border bg-surface p-3">
        <dt className="text-sm text-fg-muted">Projected by {formatDay(forecast.month_end)}</dt>
        <dd className="m-0 text-2xl font-medium tabular-nums">{projectedText(forecast.total)}</dd>
        <dd className="m-0 text-xs text-fg-muted">
          {band === null
            ? `${String(forecast.history_days)} of 7 days of history so far.`
            : `Likely ${band}.`}
        </dd>
      </div>
    </dl>
  );
}

function Budgets(props: { budgets: AiSpendForecast['budgets'] }): JSX.Element | null {
  if (props.budgets.length === 0) return null;
  return (
    <ul className="m-0 grid list-none gap-1 p-0 text-sm" aria-label="Budgets this month">
      {budgetsByUrgency(props.budgets).map((b) => {
        const consequence = budgetConsequenceText(b);
        return (
          <li key={`${b.scope}:${b.workflow_id}`}>
            <span className="font-medium">{budgetName(b)}</span> ({formatMicros(b.spent_micros)} of{' '}
            {formatMicros(b.limit_micros)}): {budgetOutlookText(b)}
            {consequence !== null && (
              <>
                {' '}
                {/* What stops, and the workflow to look at, so the alert can be acted on (D-2391). */}
                <span className="block text-xs text-fg-muted">
                  {consequence}
                  {b.scope === 'workflow' && (
                    <>
                      {' '}
                      <a href={hrefFor({ name: 'workflow', workflowId: b.workflow_id })}>
                        Open {b.workflow_id}
                      </a>
                    </>
                  )}
                </span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ForecastTable(props: {
  caption: string;
  label: string;
  rows: readonly (Series & { key: string; href?: string })[];
}): JSX.Element | null {
  if (props.rows.length === 0) return null;
  return (
    <div className="overflow-x-auto">
      <table role="table">
        <caption className="text-left label-caps text-fg-muted">{props.caption}</caption>
        <thead role="rowgroup">
          <tr role="row">
            {[props.label, 'Spent so far', 'Projected', 'Likely range'].map((h) => (
              <th key={h} role="columnheader" scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {props.rows.slice(0, FORECAST_ROWS).map((r) => (
            <tr role="row" key={r.key}>
              <td role="cell" className="font-mono text-xs">
                {r.href === undefined ? r.key : <a href={r.href}>{r.key}</a>}
              </td>
              <td role="cell" className="tabular-nums">
                {formatMicros(r.month_to_date_micros)}
              </td>
              <td role="cell" className="tabular-nums">
                {projectedText(r)}
              </td>
              <td role="cell" className="tabular-nums">
                {bandText(r) ?? '–'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The usage page's forecast (REQ-429 part two): totals, budgets, and the top workflows and models. */
export function SpendForecast(): JSX.Element {
  const q = useAiSpendForecast();
  let body: JSX.Element;
  if (q.isPending) body = <Loading />;
  else if (q.isError) body = <Unavailable onRetry={() => void q.refetch()} />;
  else {
    const f = q.data;
    body = (
      <>
        <p className="m-0 max-w-prose text-sm text-fg-muted">{methodText(f.history_days)}</p>
        <Totals forecast={f} />
        <MonthMeter forecast={f} />
        <Budgets budgets={f.budgets} />
        <ForecastTable
          caption={`Month-end forecast by workflow, top ${String(FORECAST_ROWS)}`}
          label="Workflow"
          rows={f.workflows.map((w) => ({
            ...w,
            key: w.workflow_id,
            href: hrefFor({ name: 'workflow', workflowId: w.workflow_id }),
          }))}
        />
        <ForecastTable
          caption={`Month-end forecast by model that answered, top ${String(FORECAST_ROWS)}`}
          label="Model"
          rows={f.models.map((m) => ({ ...m, key: m.model }))}
        />
      </>
    );
  }
  return (
    <section aria-labelledby="ai-forecast-title" className="grid content-start gap-2">
      <h2 id="ai-forecast-title" className="m-0 text-base">
        This month, UTC
      </h2>
      {body}
    </section>
  );
}

/** The overview's line on the month (REQ-429 part two): the totals and budgets that need a look. */
export function ForecastSummary(): JSX.Element {
  const q = useAiSpendForecast();
  const urgent = q.data?.budgets.filter((b) => b.status === 'hit' || b.status === 'will_hit');
  return (
    <section aria-labelledby="forecast-summary-title" className="grid content-start gap-2">
      <h2 id="forecast-summary-title" className="m-0 text-base">
        AI spend this month
      </h2>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <Unavailable onRetry={() => void q.refetch()} />
      ) : (
        <>
          <Totals forecast={q.data} />
          <Budgets budgets={urgent ?? []} />
        </>
      )}
      <a href={hrefFor({ name: 'ai_usage' })} className="text-sm">
        See AI usage
      </a>
    </section>
  );
}
