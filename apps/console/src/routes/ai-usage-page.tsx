import { FeatureOff } from '../components/feature-off.js';
import { useState, type JSX, type ReactNode } from 'react';
import type { AiSpend, AiSpendBreakdown } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { formatMicros } from '../app/ai-request-filter.js';
import {
  barPercent,
  cutLists,
  fillDays,
  hitRate,
  parseUsageRange,
  shareOf,
  SPEND_LIST_MAX,
  usageCsv,
  usageParams,
} from '../app/ai-usage.js';
import { TIME_RANGES, toTimeRange, type TimeRange } from '../app/run-filter.js';
import { hrefFor } from '../app/router.js';
import { Button } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { useAiSpend, useAiSpendBreakdown } from '../hooks/use-ai-spend.js';
import { SpendForecast } from './ai-forecast-panel.js';
import { SpendAnomalies } from './spend-anomaly-panel.js';
import { SpendInsights } from './ai-insights-panel.js';
import {
  aiInsightsEnabled,
  costLedgerEnabled,
  spendAnomaliesEnabled,
  useBootFlagsQuery,
} from '../hooks/use-profile.js';

/** `#/ai/usage?range=`: the window, kept as text so an unknown value falls back, not 404s. */
export interface AiUsageSearch {
  range?: string | undefined;
}

const CELL =
  'max-md:flex max-md:gap-2 max-md:border-0 max-md:py-0.5 max-md:before:w-24 ' +
  'max-md:before:shrink-0 max-md:before:text-fg-muted max-md:before:content-[attr(data-label)]';
const NUM = `${CELL} tabular-nums`;

const count = (n: number): string => n.toLocaleString('en-US');

function Tile(props: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div className="grid content-start gap-1 rounded-control border border-border bg-surface p-3">
      <dt className="text-sm text-fg-muted">{props.label}</dt>
      <dd className="m-0 text-2xl font-medium tabular-nums">{props.children}</dd>
    </div>
  );
}

function SpendTable(props: {
  caption: string;
  headers: readonly string[];
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="overflow-x-auto">
      <table role="table" className="max-md:block">
        <caption className="text-left label-caps text-fg-muted">{props.caption}</caption>
        <thead role="rowgroup" className="max-md:sr-only">
          <tr role="row">
            {props.headers.map((h) => (
              <th key={h} role="columnheader" scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup" className="max-md:grid max-md:gap-2">
          {props.children}
        </tbody>
      </table>
    </div>
  );
}

const ROW = 'max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2';

function download(spend: AiSpend, range: TimeRange): void {
  const url = URL.createObjectURL(new Blob([usageCsv(spend)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `ai-usage-${range}-${spend.to.slice(0, 10)}.csv`;
  link.click();
  // After the click's task, so the browser has started the download before the URL goes.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

function Usage(props: { spend: AiSpend }): JSX.Element {
  const { spend } = props;
  const { total } = spend;
  const cut = cutLists(spend);
  return (
    <>
      <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2">
        <Tile label="Spend">{formatMicros(total.cost_micros)}</Tile>
        <Tile label="Model calls">{count(total.calls)}</Tile>
        <Tile label="Tokens in / out">
          {count(total.prompt_tokens)} / {count(total.completion_tokens)}
        </Tile>
        <Tile label="Unpriced calls">{count(total.unpriced_calls)}</Tile>
        {total.cache_hits > 0 && (
          <Tile label="Cache hits">
            {count(total.cache_hits)} ({hitRate(total.cache_hits, total.calls)})
          </Tile>
        )}
      </dl>
      {total.unpriced_calls > 0 && (
        <p className="m-0 text-sm text-fg-muted">
          Unpriced calls had no provider cost and no price for their model, so they add nothing to
          spend.
        </p>
      )}
      {cut !== null && (
        <p className="m-0 text-sm">
          Only the dearest {SPEND_LIST_MAX} {cut} are listed, so the rows may not add up to the
          total. The total counts every call.
        </p>
      )}
      <SpendTable
        caption="Spend by workflow, dearest first"
        headers={['Workflow', 'Calls', 'Tokens in', 'Tokens out', 'Unpriced', 'Cost', 'Share']}
      >
        {spend.workflows.map((w) => (
          <tr role="row" key={w.workflow_id} className={ROW}>
            <td role="cell" data-label="Workflow" className={`${CELL} font-mono text-xs`}>
              <a href={hrefFor({ name: 'workflow', workflowId: w.workflow_id })}>{w.workflow_id}</a>
            </td>
            <td role="cell" data-label="Calls" className={NUM}>
              {count(w.calls)}
            </td>
            <td role="cell" data-label="Tokens in" className={NUM}>
              {count(w.prompt_tokens)}
            </td>
            <td role="cell" data-label="Tokens out" className={NUM}>
              {count(w.completion_tokens)}
            </td>
            <td role="cell" data-label="Unpriced" className={NUM}>
              {count(w.unpriced_calls)}
            </td>
            <td role="cell" data-label="Cost" className={NUM}>
              {formatMicros(w.cost_micros)}
            </td>
            <td role="cell" data-label="Share" className={NUM}>
              {shareOf(w.cost_micros, total.cost_micros)}
            </td>
          </tr>
        ))}
      </SpendTable>
      <SpendTable
        caption="Dearest runs"
        headers={['Run', 'Workflow', 'Calls', 'Tokens in', 'Tokens out', 'Cost']}
      >
        {spend.runs.map((r) => (
          <tr role="row" key={r.run_id} className={ROW}>
            <td role="cell" data-label="Run" className={`${CELL} font-mono text-xs`}>
              {/* A live simulation's calls are booked under its own id; there's no run to open. */}
              {r.run_id.startsWith('run_sim_') ? (
                <span>Simulation {r.run_id.slice('run_sim_'.length, 'run_sim_'.length + 8)}</span>
              ) : (
                <a href={hrefFor({ name: 'run', runId: r.run_id })}>{r.run_id}</a>
              )}
            </td>
            <td role="cell" data-label="Workflow" className={`${CELL} font-mono text-xs`}>
              {r.workflow_id}
            </td>
            <td role="cell" data-label="Calls" className={NUM}>
              {count(r.calls)}
            </td>
            <td role="cell" data-label="Tokens in" className={NUM}>
              {count(r.prompt_tokens)}
            </td>
            <td role="cell" data-label="Tokens out" className={NUM}>
              {count(r.completion_tokens)}
            </td>
            <td role="cell" data-label="Cost" className={NUM}>
              {formatMicros(r.cost_micros)}
            </td>
          </tr>
        ))}
      </SpendTable>
    </>
  );
}

const DAY_LABEL = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

/** The window split by UTC day, model and step (REQ-418 part four), read beside the roll-up. */
function Splits(props: { params: URLSearchParams }): JSX.Element {
  const split = useAiSpendBreakdown(props.params);
  if (split.isPending) return <Loading />;
  if (split.isError) {
    return <ErrorBanner error={split.error} onRetry={() => void split.refetch()} />;
  }
  return <SplitTables breakdown={split.data} />;
}

function SplitTables(props: { breakdown: AiSpendBreakdown }): JSX.Element {
  const { breakdown } = props;
  const total = breakdown.total.cost_micros;
  const days = fillDays(breakdown);
  const dearest = days.reduce(
    (max, d) => (BigInt(d.cost_micros) > BigInt(max) ? d.cost_micros : max),
    '0',
  );
  return (
    <>
      <SpendTable caption="Spend by day, UTC" headers={['Day', 'Calls', 'Cost', 'Relative']}>
        {days.map((d) => (
          <tr role="row" key={d.day} className={ROW}>
            <td role="cell" data-label="Day" className={CELL}>
              <time dateTime={d.day}>{DAY_LABEL.format(Date.parse(d.day))}</time>
            </td>
            <td role="cell" data-label="Calls" className={NUM}>
              {count(d.calls)}
            </td>
            <td role="cell" data-label="Cost" className={NUM}>
              {formatMicros(d.cost_micros)}
            </td>
            <td role="cell" data-label="Relative" className={`${CELL} w-40`}>
              {/* The cost cell says it in words; the bar is for the eye. */}
              <svg
                aria-hidden="true"
                className="block h-2 w-full text-accent"
                viewBox="0 0 100 2"
                preserveAspectRatio="none"
              >
                <rect width={barPercent(d.cost_micros, dearest)} height="2" fill="currentColor" />
              </svg>
            </td>
          </tr>
        ))}
      </SpendTable>
      <SpendTable
        caption="Spend by model that answered, dearest first"
        headers={['Model', 'Calls', 'Tokens in', 'Tokens out', 'Unpriced', 'Cost', 'Share']}
      >
        {breakdown.models.map((m) => (
          <tr role="row" key={m.model} className={ROW}>
            <td role="cell" data-label="Model" className={`${CELL} font-mono text-xs`}>
              {m.model}
            </td>
            <td role="cell" data-label="Calls" className={NUM}>
              {count(m.calls)}
            </td>
            <td role="cell" data-label="Tokens in" className={NUM}>
              {count(m.prompt_tokens)}
            </td>
            <td role="cell" data-label="Tokens out" className={NUM}>
              {count(m.completion_tokens)}
            </td>
            <td role="cell" data-label="Unpriced" className={NUM}>
              {count(m.unpriced_calls)}
            </td>
            <td role="cell" data-label="Cost" className={NUM}>
              {formatMicros(m.cost_micros)}
            </td>
            <td role="cell" data-label="Share" className={NUM}>
              {shareOf(m.cost_micros, total)}
            </td>
          </tr>
        ))}
      </SpendTable>
      <SpendTable
        caption="Spend by step, dearest first"
        headers={['Step', 'Workflow', 'Calls', 'Cost', 'Share']}
      >
        {breakdown.nodes.map((n) => (
          <tr role="row" key={`${n.workflow_id}\u0000${n.node_id}`} className={ROW}>
            <td role="cell" data-label="Step" className={`${CELL} font-mono text-xs`}>
              {n.node_id}
            </td>
            <td role="cell" data-label="Workflow" className={`${CELL} font-mono text-xs`}>
              <a href={hrefFor({ name: 'workflow', workflowId: n.workflow_id })}>{n.workflow_id}</a>
            </td>
            <td role="cell" data-label="Calls" className={NUM}>
              {count(n.calls)}
            </td>
            <td role="cell" data-label="Cost" className={NUM}>
              {formatMicros(n.cost_micros)}
            </td>
            <td role="cell" data-label="Share" className={NUM}>
              {shareOf(n.cost_micros, total)}
            </td>
          </tr>
        ))}
      </SpendTable>
    </>
  );
}

/**
 * Spend for one window (REQ-418 part one). Remounted per window by the page, so the window's
 * start belongs to one read and moving between windows never mixes two snapshots.
 */
export function AiUsage(props: {
  range: TimeRange;
  onRange: (range: TimeRange) => void;
}): JSX.Element {
  const { range } = props;
  const [params] = useState(() => usageParams(range, Date.now()));
  const spend = useAiSpend(params);
  if (spend.error instanceof ApiError && spend.error.status === 403) {
    return <p className="m-0 text-fg-muted">Your sign-in can&apos;t read AI usage.</p>;
  }
  const data = spend.data;
  return (
    <div className="grid min-w-0 content-start gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 label-caps text-fg-muted">
          Window
          <select
            className="font-sans text-sm normal-case tracking-normal text-fg"
            value={range}
            onChange={(e) => {
              const next = toTimeRange(e.currentTarget.value);
              if (next !== null) props.onRange(next);
            }}
          >
            {Object.entries(TIME_RANGES).map(([key, r]) => (
              <option key={key} value={key}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        {data !== undefined && data.total.calls > 0 && (
          <Button
            variant="secondary"
            onClick={() => {
              download(data, range);
            }}
          >
            Download CSV
          </Button>
        )}
      </div>
      {data !== undefined && (
        <p className="m-0 text-sm text-fg-muted">
          From <Time value={data.from} /> to <Time value={data.to} />.
        </p>
      )}
      {spend.isPending && <Loading />}
      {spend.error !== null && (
        <ErrorBanner error={spend.error} onRetry={() => void spend.refetch()} />
      )}
      {data !== undefined &&
        (data.total.calls === 0 ? (
          <EmptyState title="No AI spend in this window">
            AI steps book each model call here, with its tokens and cost, once they run.
          </EmptyState>
        ) : (
          <>
            <Usage spend={data} />
            <Splits params={params} />
          </>
        ))}
    </div>
  );
}

/**
 * `#/ai/usage` for a signed-in session (REQ-418): spend when the api serves it, production with
 * `RELAY_COST_LEDGER` on, and a plain line otherwise, so no call goes to a route that is 404.
 */
export function AiUsagePage(props: {
  search: AiUsageSearch;
  onChange: (search: AiUsageSearch) => void;
}): JSX.Element {
  const flags = useBootFlagsQuery();
  const range = parseUsageRange(props.search.range);
  return (
    <section aria-labelledby="ai-usage-title" className="grid content-start gap-3">
      <h1 id="ai-usage-title">AI usage</h1>
      <p className="m-0 max-w-prose text-sm text-fg-muted">
        What AI steps spent: model calls, tokens and cost from the cost ledger, in total, by
        workflow and for the dearest runs.
      </p>
      {flags.isPending ? (
        <Loading />
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : costLedgerEnabled(flags.data) ? (
        <>
          {aiInsightsEnabled(flags.data) ? <SpendInsights /> : null}
          <SpendForecast />
          {spendAnomaliesEnabled(flags.data) && <SpendAnomalies />}
          <AiUsage
            key={range}
            range={range}
            onRange={(next) => {
              props.onChange({ range: next });
            }}
          />
        </>
      ) : (
        <FeatureOff
          name="Usage and cost"
          what="What AI steps spend, by workflow, model and day, with budgets and a month-end forecast."
        >
          The AI usage page is off. It needs the production profile with RELAY_COST_LEDGER on.
        </FeatureOff>
      )}
    </section>
  );
}
