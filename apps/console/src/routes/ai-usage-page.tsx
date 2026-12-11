import { FeatureOff } from '../components/feature-off.js';
import { useState, type JSX, type ReactNode } from 'react';
import { leadText } from '../app/ai-forecast.js';
import { KpiStrip, Kpi } from '../components/kpi-strip.js';
import { PageHeader } from '../components/page-header.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { Spark } from '../components/spark.js';
import { SpendDays } from './ai-spend-days.js';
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
import { useAiSpend, useAiSpendBreakdown, useAiSpendForecast } from '../hooks/use-ai-spend.js';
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

function SpendTable(props: {
  caption: string;
  headers: readonly string[];
  children: ReactNode;
  /** False for a table only assistive tech reads: a hidden scroller would be an unreachable focus stop. */
  scroll?: boolean;
}): JSX.Element {
  const table = (
    <table role="table" className="w-full max-md:block">
      {/* The panel's title says it on screen; the caption names the table for assistive tech. */}
      <caption className="visually-hidden">{props.caption}</caption>
      <thead role="rowgroup" className="max-md:sr-only">
        <tr role="row">
          {props.headers.map((h) => (
            <th key={h} role="columnheader" scope="col">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup" className="max-md:grid max-md:gap-2 max-md:p-3">
        {props.children}
      </tbody>
    </table>
  );
  return props.scroll === false ? table : <div className="overflow-x-auto">{table}</div>;
}

/** A cost's share of the dearest row as a bar beside the figure, as in the preview's tables. */
function CostBar(props: { part: string; max: string }): JSX.Element {
  return (
    // The cost cell says it in words; the bar is for the eye.
    <svg
      aria-hidden="true"
      className="mr-2 inline-block h-1.5 w-24 align-middle text-accent max-md:hidden"
      viewBox="0 0 100 2"
      preserveAspectRatio="none"
    >
      <rect width="100" height="2" className="fill-subtle" />
      <rect width={barPercent(props.part, props.max)} height="2" fill="currentColor" />
    </svg>
  );
}

const dearestOf = (rows: readonly { cost_micros: string }[]): string =>
  rows.reduce((max, r) => (BigInt(r.cost_micros) > BigInt(max) ? r.cost_micros : max), '0');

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

const toDollars = (micros: string): number => Number(BigInt(micros)) / 1e6;

/** The window's key numbers in one strip, each with its trend by day when the split is in. */
function Tiles(props: { spend: AiSpend; days: readonly DaySpendRow[] | null }): JSX.Element {
  const { total } = props.spend;
  const days = props.days ?? [];
  const spark = (
    values: number[],
    tone: 'ink' | 'success' | 'accent' = 'ink',
  ): JSX.Element | undefined =>
    days.length < 2 ? undefined : <Spark values={values} tone={tone} />;
  return (
    <KpiStrip>
      <Kpi
        label="Spend"
        spark={spark(
          days.map((d) => toDollars(d.cost_micros)),
          'accent',
        )}
      >
        {formatMicros(total.cost_micros)}
      </Kpi>
      <Kpi label="Model calls" spark={spark(days.map((d) => d.calls))}>
        {count(total.calls)}
      </Kpi>
      <Kpi
        label="Tokens in / out"
        spark={spark(days.map((d) => d.prompt_tokens + d.completion_tokens))}
      >
        {count(total.prompt_tokens)} / {count(total.completion_tokens)}
      </Kpi>
      {total.cache_hits > 0 && (
        <Kpi
          label="Cache hits"
          spark={spark(
            days.map((d) => d.cache_hits),
            'success',
          )}
        >
          {count(total.cache_hits)} ({hitRate(total.cache_hits, total.calls)})
        </Kpi>
      )}
      <Kpi label="Unpriced calls" spark={spark(days.map((d) => d.unpriced_calls))}>
        {count(total.unpriced_calls)}
      </Kpi>
    </KpiStrip>
  );
}

type DaySpendRow = ReturnType<typeof fillDays>[number];

function WorkflowTable(props: { spend: AiSpend }): JSX.Element {
  const { spend } = props;
  const { total } = spend;
  const dearest = dearestOf(spend.workflows);
  return (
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
          <td role="cell" data-label="Cost" className={`${NUM} whitespace-nowrap`}>
            <CostBar part={w.cost_micros} max={dearest} />
            {formatMicros(w.cost_micros)}
          </td>
          <td role="cell" data-label="Share" className={NUM}>
            {shareOf(w.cost_micros, total.cost_micros)}
          </td>
        </tr>
      ))}
    </SpendTable>
  );
}

function RunTable(props: { spend: AiSpend }): JSX.Element {
  return (
    <SpendTable
      caption="Dearest runs"
      headers={['Run', 'Workflow', 'Calls', 'Tokens in', 'Tokens out', 'Cost']}
    >
      {props.spend.runs.map((r) => (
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
  );
}

function DayTable(props: { days: readonly DaySpendRow[] }): JSX.Element {
  const dearest = dearestOf(props.days);
  return (
    <SpendTable
      caption="Spend by day, UTC"
      headers={['Day', 'Calls', 'Cost', 'Relative']}
      scroll={false}
    >
      {props.days.map((d) => (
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
            <CostBar part={d.cost_micros} max={dearest} />
          </td>
        </tr>
      ))}
    </SpendTable>
  );
}

function ModelTable(props: { breakdown: AiSpendBreakdown }): JSX.Element {
  const { breakdown } = props;
  const total = breakdown.total.cost_micros;
  return (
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
  );
}

function StepTable(props: { breakdown: AiSpendBreakdown }): JSX.Element {
  const { breakdown } = props;
  const total = breakdown.total.cost_micros;
  return (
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
  );
}

const DAY_LABEL = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

/** A split that failed to load: its own error and retry, while the totals stay. */
function SplitError(props: { split: ReturnType<typeof useAiSpendBreakdown> }): JSX.Element {
  return <ErrorBanner error={props.split.error} onRetry={() => void props.split.refetch()} />;
}

/**
 * The window's numbers (REQ-418): tiles, the day chart beside `aside`, then where the spend
 * went by workflow, run, model and step, each in its own panel as in the app preview (D-2490).
 */
function Usage(props: { spend: AiSpend; params: URLSearchParams; aside: ReactNode }): JSX.Element {
  const { spend } = props;
  // The window split by UTC day, model and step (REQ-418 part four), read beside the roll-up.
  const split = useAiSpendBreakdown(props.params);
  const days = split.data === undefined ? null : fillDays(split.data);
  const cut = cutLists(spend);
  const splitBody = (render: (b: AiSpendBreakdown) => JSX.Element): JSX.Element =>
    split.data === undefined ? (
      <div className={PANEL_PAD}>
        <Loading />
      </div>
    ) : (
      render(split.data)
    );
  return (
    <>
      <Tiles spend={spend} days={days} />
      {spend.total.unpriced_calls > 0 && (
        <p className="m-0 text-sm text-fg-muted">
          Unpriced calls had no provider cost and no price for their model, so they add nothing to
          spend.
        </p>
      )}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <Panel titleId="ai-days-title" title="Spend by day, UTC" flush>
          {split.isError ? (
            <div className={PANEL_PAD}>
              <SplitError split={split} />
            </div>
          ) : days === null ? (
            <div className={PANEL_PAD}>
              <Loading />
            </div>
          ) : (
            <>
              <div className="px-4 pt-4 pb-2">
                <SpendDays days={days} />
              </div>
              {/* The chart is for the eye; every day's figures are here for assistive tech. */}
              <div className="visually-hidden">
                <DayTable days={days} />
              </div>
            </>
          )}
        </Panel>
        {props.aside}
      </div>
      {cut !== null && (
        <p className="m-0 text-sm">
          Only the dearest {SPEND_LIST_MAX} {cut} are listed, so the rows may not add up to the
          total. The total counts every call.
        </p>
      )}
      <Panel titleId="ai-workflows-title" title="Where it goes, by workflow" flush>
        <WorkflowTable spend={spend} />
      </Panel>
      {/* A failed split says so once, in the day panel; these wait for it to load. */}
      {!split.isError && (
        <div className="grid items-start gap-4 2xl:grid-cols-2">
          <Panel titleId="ai-models-title" title="By model that answered" flush>
            {splitBody((b) => (
              <ModelTable breakdown={b} />
            ))}
          </Panel>
          <Panel titleId="ai-steps-title" title="By step" flush>
            {splitBody((b) => (
              <StepTable breakdown={b} />
            ))}
          </Panel>
        </div>
      )}
      <Panel titleId="ai-runs-title" title="Dearest runs" flush>
        <RunTable spend={spend} />
      </Panel>
    </>
  );
}

/** The window as one segmented control, as the preview's 7d / MTD / 90d switch. */
function WindowPicker(props: {
  range: TimeRange;
  onRange: (range: TimeRange) => void;
}): JSX.Element {
  return (
    <div
      role="group"
      aria-label="Window"
      className="inline-flex flex-wrap gap-0.5 rounded-control border border-border-strong bg-surface p-0.5"
    >
      {Object.keys(TIME_RANGES).map((name) => {
        const key = toTimeRange(name);
        if (key === null) return null;
        const current = key === props.range;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={current}
            title={TIME_RANGES[key].label}
            className={`rounded-control px-2 py-0.5 font-mono text-sm ${
              current
                ? 'border-0 bg-primary text-on-primary'
                : 'border-0 bg-transparent text-fg hover:bg-hover'
            }`}
            onClick={() => {
              if (!current) props.onRange(key);
            }}
          >
            {key}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Spend for one window (REQ-418 part one). Remounted per window by the page, so the window's
 * start belongs to one read and moving between windows never mixes two snapshots.
 */
export function AiUsage(props: {
  range: TimeRange;
  onRange: (range: TimeRange) => void;
  /** What sits beside the day chart: insights, or the month. */
  aside?: ReactNode;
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
      <div className="flex flex-wrap items-center gap-3">
        <p className="m-0 min-w-0 flex-[1_1_16rem] label-caps text-fg-muted">
          {TIME_RANGES[range].label}
          {data !== undefined && (
            <span className="normal-case tracking-normal">
              {' '}
              · from <Time value={data.from} /> to <Time value={data.to} />
            </span>
          )}
        </p>
        <WindowPicker range={range} onRange={props.onRange} />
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
      {spend.isPending && <Loading />}
      {spend.error !== null && (
        <ErrorBanner error={spend.error} onRetry={() => void spend.refetch()} />
      )}
      {data !== undefined &&
        (data.total.calls === 0 ? (
          <>
            <EmptyState title="No AI spend in this window">
              AI steps book each model call here, with its tokens and cost, once they run.
            </EmptyState>
            {props.aside}
          </>
        ) : (
          <Usage spend={data} params={params} aside={props.aside} />
        ))}
    </div>
  );
}

const LEAD_TONE = {
  ok: 'text-success-text',
  warn: 'text-status-waiting-approval-fg',
  over: 'text-danger-text',
  none: '',
} as const;

/** The page's headline from the month's forecast (D-2490); nothing until it loads. */
function Lead(): JSX.Element | null {
  const q = useAiSpendForecast();
  if (q.data === undefined) return null;
  const lead = leadText(q.data);
  return (
    <p data-lead="" className="m-0 -mt-2 max-w-3xl text-lg font-semibold text-pretty">
      <span className={LEAD_TONE[lead.tone]}>{lead.verdict}</span>
      {lead.rest}
    </p>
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
  const on = flags.data !== undefined && costLedgerEnabled(flags.data);
  return (
    <section aria-labelledby="ai-usage-title" className="grid min-w-0 content-start gap-4">
      <PageHeader
        titleId="ai-usage-title"
        title="AI usage"
        eyebrow="AI · Model calls, tokens and cost"
        actions={
          on ? (
            <a href={hrefFor({ name: 'settings', page: 'ai' })}>Budgets and routes</a>
          ) : undefined
        }
      />
      {flags.isPending ? (
        <Loading />
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : costLedgerEnabled(flags.data) ? (
        <>
          <Lead />
          <AiUsage
            key={range}
            range={range}
            onRange={(next) => {
              props.onChange({ range: next });
            }}
            aside={aiInsightsEnabled(flags.data) ? <SpendInsights /> : null}
          />
          <SpendForecast />
          {spendAnomaliesEnabled(flags.data) && <SpendAnomalies />}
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
