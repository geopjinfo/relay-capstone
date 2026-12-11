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
import { Kpi, KpiStrip } from '../components/kpi-strip.js';
import { Loading } from '../components/loading.js';
import { Panel, PANEL_LIST, PANEL_PAD, PANEL_ROW } from '../components/panel.js';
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
    <KpiStrip>
      <Kpi label="Spent this month">{formatMicros(forecast.total.month_to_date_micros)}</Kpi>
      <Kpi
        label={`Projected by ${formatDay(forecast.month_end)}`}
        detail={
          band === null
            ? `${String(forecast.history_days)} of 7 days of history so far.`
            : `Likely ${band}.`
        }
      >
        {projectedText(forecast.total)}
      </Kpi>
    </KpiStrip>
  );
}

/** A budget's month so far as a thin bar, red once reached; the sentence beside says it. */
function BudgetBar(props: { budget: AiSpendForecast['budgets'][number] }): JSX.Element {
  const { budget } = props;
  const limit = BigInt(budget.limit_micros);
  const spent = BigInt(budget.spent_micros);
  const width = limit === 0n ? 100 : Math.min(100, Number((spent * 1000n) / limit) / 10);
  return (
    <svg
      aria-hidden="true"
      className="mt-1.5 block h-1.5 w-full max-w-md"
      viewBox="0 0 100 2"
      preserveAspectRatio="none"
    >
      <rect width="100" height="2" className="fill-subtle" />
      <rect
        width={width}
        height="2"
        className={
          budget.status === 'hit'
            ? 'fill-danger-solid'
            : budget.status === 'will_hit'
              ? 'fill-status-waiting-approval-dot'
              : 'fill-accent'
        }
      />
    </svg>
  );
}

function Budgets(props: { budgets: AiSpendForecast['budgets'] }): JSX.Element | null {
  if (props.budgets.length === 0) return null;
  return (
    <ul className={`${PANEL_LIST} text-sm`} aria-label="Budgets this month">
      {budgetsByUrgency(props.budgets).map((b) => {
        const consequence = budgetConsequenceText(b);
        return (
          <li key={`${b.scope}:${b.workflow_id}`} className={PANEL_ROW}>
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
            <BudgetBar budget={b} />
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
    <div className="min-w-0 overflow-x-auto">
      <table role="table" className="w-full">
        <caption className="px-4 pt-3 pb-1 text-left label-caps text-fg-muted">
          {props.caption}
        </caption>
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
  if (q.isPending)
    body = (
      <div className={PANEL_PAD}>
        <Loading />
      </div>
    );
  else if (q.isError)
    body = (
      <div className={PANEL_PAD}>
        <Unavailable onRetry={() => void q.refetch()} />
      </div>
    );
  else {
    const f = q.data;
    body = (
      <>
        <div className={`grid gap-3 ${PANEL_PAD}`}>
          <p className="m-0 max-w-prose text-sm text-fg-muted">{methodText(f.history_days)}</p>
          <Totals forecast={f} />
          <MonthMeter forecast={f} />
        </div>
        {f.budgets.length > 0 && (
          <div className="border-t border-border">
            <Budgets budgets={f.budgets} />
          </div>
        )}
        <div className="grid border-t border-border 2xl:grid-cols-2 2xl:divide-x 2xl:divide-border">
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
        </div>
      </>
    );
  }
  return (
    <Panel titleId="ai-forecast-title" title="This month, UTC" flush>
      {body}
    </Panel>
  );
}

/** The overview's line on the month (REQ-429 part two): the totals and budgets that need a look. */
export function ForecastSummary(): JSX.Element {
  const q = useAiSpendForecast();
  const urgent = q.data?.budgets.filter((b) => b.status === 'hit' || b.status === 'will_hit');
  return (
    <Panel
      titleId="forecast-summary-title"
      title="AI spend this month"
      flush
      actions={
        <a href={hrefFor({ name: 'ai_usage' })} className="text-sm">
          See AI usage
        </a>
      }
    >
      {q.isPending ? (
        <div className={PANEL_PAD}>
          <Loading />
        </div>
      ) : q.isError ? (
        <div className={PANEL_PAD}>
          <Unavailable onRetry={() => void q.refetch()} />
        </div>
      ) : (
        <>
          <div className={PANEL_PAD}>
            <Totals forecast={q.data} />
          </div>
          {urgent !== undefined && urgent.length > 0 && (
            <div className="border-t border-border">
              <Budgets budgets={urgent} />
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
