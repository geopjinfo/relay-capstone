import { lazy, Suspense, useRef, useState, type JSX, type ReactNode } from 'react';
import type { Approval, RunSummary, Stats } from '@relay/contract';
import {
  fillColumns,
  OVERVIEW_RANGE_KEYS,
  OVERVIEW_RANGES,
  overviewSearch,
  type OverviewRange,
} from '../app/overview-range.js';
import { hrefFor } from '../app/router.js';
import { useSignedIn } from '../app/use-signed-in.js';
import { stringifySearch } from '../app/search.js';
import { formatRate } from '../app/workflow-stats.js';
import { Duration } from '../components/duration.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { RelativeTime } from '../components/relative-time.js';
import { StatusChip } from '../components/status-chip.js';
import {
  useAttentionRuns,
  useOverviewStats,
  useRecentRuns,
  useWaitingApprovals,
} from '../hooks/use-overview.js';
import { useAiUsageNav } from '../hooks/use-profile.js';
import { ForecastSummary } from './ai-forecast-panel.js';
import { GettingStartedPanel } from './getting-started-panel.js';
import { useChangeFlash } from '../motion/use-change-flash.js';

// The chart is the charts chunk (REQ-244): only this page loads it.
const RunsChart = lazy(async () => {
  const module = await import('../charts/runs-chart.js');
  return { default: module.RunsChart };
});

const COUNT = new Intl.NumberFormat();

/** How many rows each list on the page shows; each links on to its full list. */
const ATTENTION_ROWS = 5;
const RECENT_ROWS = 10;

/** The runs list over the same range, optionally narrowed to some statuses (REQ-246). */
function runsHref(range: OverviewRange, status?: string): string {
  return `#/runs${stringifySearch({ range, ...(status === undefined ? {} : { status }) })}`;
}

function approvalHref(approvalId: string): string {
  return `#/approvals${stringifySearch({ approval: approvalId })}`;
}

/**
 * One KPI. `value` is what it shows, as text: when a poll changes it the tile tints once
 * (REQ-357), or says "updated" under reduced motion. The number itself never tweens.
 */
function Tile(props: {
  label: string;
  /** Null while unknown. */
  value: string | null;
  range: OverviewRange;
  children: ReactNode;
  detail?: ReactNode;
}): JSX.Element {
  const { value, range } = props;
  // Only a poll's change to a known value of the same range is news: the first values, a new
  // range's and those back after a failed read just appear.
  const [seen, setSeen] = useState({ value, range, changes: 0 });
  if (seen.value !== value || seen.range !== range) {
    const news = seen.range === range && seen.value !== null && value !== null;
    setSeen({ value, range, changes: seen.changes + (news ? 1 : 0) });
  }
  const { ref, updated } = useChangeFlash<HTMLDivElement>(String(seen.changes));
  return (
    <div
      ref={ref}
      className="grid content-start gap-1 rounded-control border border-border bg-surface p-3"
    >
      <dt className="text-sm text-fg-muted">{props.label}</dt>
      <dd className="m-0 text-2xl font-medium tabular-nums">{props.children}</dd>
      {updated && <dd className="m-0 text-xs text-fg-muted">updated</dd>}
      {props.detail !== undefined && <dd className="m-0 text-xs text-fg-muted">{props.detail}</dd>}
    </div>
  );
}

function Unknown(): JSX.Element {
  return (
    <>
      <span aria-hidden="true">–</span>
      <span className="visually-hidden">unknown</span>
    </>
  );
}

/** The KPI tiles; each shows a dash while the stats are unknown, so the grid never jumps. */
function Tiles(props: { stats: Stats | undefined; range: OverviewRange }): JSX.Element {
  const { stats, range } = props;
  const failed = stats?.runs.by_status.failed;
  return (
    <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2">
      <Tile
        label="Runs"
        value={stats === undefined ? null : String(stats.runs.total)}
        range={range}
      >
        {stats === undefined ? (
          <Unknown />
        ) : (
          <a href={runsHref(range)}>
            {COUNT.format(stats.runs.total)}
            <span className="visually-hidden"> runs, open the list</span>
          </a>
        )}
      </Tile>
      <Tile
        label="Success rate"
        value={stats === undefined ? null : String(stats.success_rate)}
        range={range}
        detail="Of runs that ended"
      >
        {stats === undefined ? <Unknown /> : formatRate(stats.success_rate)}
      </Tile>
      <Tile label="Failed" value={failed === undefined ? null : String(failed)} range={range}>
        {failed === undefined ? (
          <Unknown />
        ) : failed === 0 ? (
          '0'
        ) : (
          <a href={runsHref(range, 'failed')} className="text-danger-text">
            {COUNT.format(failed)}
            <span className="visually-hidden"> failed runs, open the list</span>
          </a>
        )}
      </Tile>
      <Tile
        label="Duration, p50 / p95"
        value={
          stats === undefined
            ? null
            : `${String(stats.duration_ms.p50)}/${String(stats.duration_ms.p95)}`
        }
        range={range}
      >
        {stats === undefined ? (
          <Unknown />
        ) : (
          <span className="text-base">
            <Duration ms={stats.duration_ms.p50} /> / <Duration ms={stats.duration_ms.p95} />
          </span>
        )}
      </Tile>
      <Tile
        label="Approvals waiting"
        value={stats === undefined ? null : String(stats.approvals_pending)}
        range={range}
        detail="Right now, whatever the range"
      >
        {stats === undefined ? (
          <Unknown />
        ) : (
          <a href={hrefFor({ name: 'approvals' })}>
            {COUNT.format(stats.approvals_pending)}
            <span className="visually-hidden"> approvals waiting, open the inbox</span>
          </a>
        )}
      </Tile>
      <Tile
        label="AI tokens"
        value={stats === undefined ? null : String(stats.ai_tokens_used)}
        range={range}
        detail="Cost comes with the usage ledger"
      >
        {stats === undefined ? <Unknown /> : COUNT.format(stats.ai_tokens_used)}
      </Tile>
    </dl>
  );
}

function RangePicker(props: { range: OverviewRange }): JSX.Element {
  return (
    <nav aria-label="Range" className="flex flex-wrap gap-1">
      {OVERVIEW_RANGE_KEYS.map((key) => {
        const current = key === props.range;
        return (
          <a
            key={key}
            href={`#/${stringifySearch(overviewSearch(key))}`}
            aria-current={current ? 'true' : undefined}
            className={`rounded-control border px-2 py-1 text-sm no-underline ${
              current
                ? 'border-primary bg-primary text-on-primary'
                : 'border-border-strong bg-surface text-fg hover:bg-hover'
            }`}
          >
            {OVERVIEW_RANGES[key].label}
          </a>
        );
      })}
    </nav>
  );
}

function ApprovalItem(props: { approval: Approval; now: number }): JSX.Element {
  const { approval, now } = props;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2">
      <StatusChip status="waiting_approval" labelled />
      <a href={approvalHref(approval.id)}>
        {approval.message === '' ? approval.id : approval.message}
      </a>
      <span className="text-sm text-fg-muted">
        {approval.workflow_id}, waiting since <RelativeTime value={approval.created_at} now={now} />
      </span>
    </li>
  );
}

function RunItem(props: { run: RunSummary; now: number }): JSX.Element {
  const { run, now } = props;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2">
      <StatusChip status={run.status} labelled />
      <a href={hrefFor({ name: 'run', runId: run.run_id })}>{run.workflow_name}</a>
      <span className="font-mono text-xs text-fg-muted">{run.run_id}</span>
      <span className="text-sm text-fg-muted">
        {run.error?.message ?? null}
        {run.error !== null && ', '}
        <RelativeTime value={run.created_at} now={now} />
      </span>
    </li>
  );
}

/**
 * What needs a person: the oldest approvals waiting, then runs in the range that failed or were
 * cancelled, newest first. Acknowledging a run to clear it is REQ-372; until then a run leaves
 * the list when it leaves the range.
 */
function Attention(props: { range: OverviewRange }): JSX.Element {
  const approvals = useWaitingApprovals();
  const runs = useAttentionRuns(props.range);
  const waiting = approvals.data?.approvals.slice(0, ATTENTION_ROWS) ?? [];
  const ended = runs.data?.runs.slice(0, ATTENTION_ROWS) ?? [];
  const loading = approvals.isPending || runs.isPending;
  return (
    <section aria-labelledby="attention-title" className="grid gap-2">
      <h2 id="attention-title" className="m-0 text-base">
        Needs attention
      </h2>
      {approvals.error !== null && <ErrorBanner error={approvals.error} />}
      {runs.error !== null && <ErrorBanner error={runs.error} />}
      {loading && <Loading />}
      {/* Only when both lists answered: a failed one is not an all-clear. */}
      {approvals.isSuccess && runs.isSuccess && waiting.length === 0 && ended.length === 0 && (
        <p className="m-0 text-sm text-fg-muted">
          Nothing needs attention: no approval is waiting and no run failed or was cancelled in the
          last {OVERVIEW_RANGES[props.range].label}.
        </p>
      )}
      {waiting.length > 0 && (
        <>
          <h3 className="m-0 text-sm font-medium">Approvals waiting, oldest first</h3>
          <ul className="m-0 grid list-none gap-1 p-0">
            {waiting.map((a) => (
              <ApprovalItem key={a.id} approval={a} now={approvals.dataUpdatedAt} />
            ))}
          </ul>
          <a href={hrefFor({ name: 'approvals' })} className="text-sm">
            All approvals waiting
          </a>
        </>
      )}
      {ended.length > 0 && (
        <>
          <h3 className="m-0 text-sm font-medium">Failed or cancelled, newest first</h3>
          <ul className="m-0 grid list-none gap-1 p-0">
            {ended.map((r) => (
              <RunItem key={r.run_id} run={r} now={runs.dataUpdatedAt} />
            ))}
          </ul>
          <a href={runsHref(props.range, 'failed,cancelled')} className="text-sm">
            All failed or cancelled runs
          </a>
        </>
      )}
    </section>
  );
}

function RecentRuns(): JSX.Element {
  const recent = useRecentRuns();
  const rows = recent.data?.runs.slice(0, RECENT_ROWS) ?? [];
  return (
    <section aria-labelledby="recent-title" className="grid gap-2">
      <h2 id="recent-title" className="m-0 text-base">
        Recent runs
      </h2>
      {recent.isPending && <Loading />}
      {recent.error !== null && <ErrorBanner error={recent.error} />}
      {recent.isSuccess && rows.length === 0 && (
        <EmptyState title="No runs yet">
          Publish a workflow and start a run from its page, or send its webhook.
        </EmptyState>
      )}
      {rows.length > 0 && (
        <>
          <ul className="m-0 grid list-none gap-1 p-0">
            {rows.map((r) => (
              <RunItem key={r.run_id} run={r} now={recent.dataUpdatedAt} />
            ))}
          </ul>
          <a href={hrefFor({ name: 'runs', workflowId: null })} className="text-sm">
            All runs
          </a>
        </>
      )}
    </section>
  );
}

/**
 * The signed-in home (REQ-248): KPI tiles and a runs-by-status chart for the chosen range from
 * one `GET /stats`, then what needs attention and the newest runs. The range is in the URL
 * (`#/?range=7d`). A stats failure blanks the tiles and the chart and says so; the lists still
 * work. A token tab never renders this: its home stays v1's workflows list.
 */
export function OverviewPage(props: { range: OverviewRange }): JSX.Element {
  const { range } = props;
  const { bucket, label } = OVERVIEW_RANGES[range];
  const stats = useOverviewStats(range);
  // After a failed poll the old numbers stay cached, but the page no longer vouches for them.
  const known = stats.data !== undefined && !stats.isError ? stats.data : undefined;
  const chartLabel = `Runs created in the last ${label}, per ${bucket}`;
  // Only where the usage page is linked: a signed-in session in production with the ledger on.
  const showSpend = useAiUsageNav(useSignedIn());
  const title = useRef<HTMLHeadingElement>(null);
  // The chart grows on its first reveal only; after the range changes, a new chart fades in.
  const [firstRange] = useState(range);
  const [rangeChanged, setRangeChanged] = useState(false);
  if (!rangeChanged && range !== firstRange) setRangeChanged(true);
  return (
    <section aria-labelledby="overview-title" className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 id="overview-title" ref={title} tabIndex={-1} className="m-0">
          Overview
        </h1>
        <RangePicker range={range} />
      </div>
      {/* Mounted from the start, so a screen reader announces the text when it appears. */}
      <p role="status" className="m-0 text-sm text-fg-muted empty:hidden">
        {stats.isError
          ? 'The numbers for this range couldn’t load, so the tiles and chart are blank. The lists below still work.'
          : null}
      </p>
      <GettingStartedPanel
        onHidden={() => {
          title.current?.focus();
        }}
      />
      <Tiles stats={known?.stats} range={range} />
      {known === undefined ? (
        stats.isPending && <Loading />
      ) : (
        <Suspense fallback={<Loading />}>
          <RunsChart
            key={range}
            entrance={rangeChanged ? 'fade' : 'grow'}
            label={chartLabel}
            bucket={bucket}
            // The last column holds whichever is later, the api's window end or this clock, so
            // runs a slower client clock hasn't reached yet still have a column.
            columns={fillColumns(
              known.stats.series,
              known.stats.from,
              Math.max(known.now, Date.parse(known.stats.to) - 1),
              bucket,
            )}
          />
        </Suspense>
      )}
      {showSpend && <ForecastSummary />}
      <div className="grid gap-4 md:grid-cols-2">
        <Attention range={range} />
        <RecentRuns />
      </div>
    </section>
  );
}
