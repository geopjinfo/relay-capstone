import { lazy, Suspense, useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { Approval, RunSummary, Stats } from '@relay/contract';
import {
  fillColumns,
  OVERVIEW_RANGE_KEYS,
  OVERVIEW_RANGES,
  overviewSearch,
  type OverviewRange,
} from '../app/overview-range.js';
import { useAnnounce } from '../app/announcer.js';
import { hrefFor } from '../app/router.js';
import { useSignedIn } from '../app/use-signed-in.js';
import { stringifySearch } from '../app/search.js';
import { formatRate } from '../app/workflow-stats.js';
import { Button } from '../components/button.js';
import { Duration } from '../components/duration.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { RelativeTime } from '../components/relative-time.js';
import { StatusChip } from '../components/status-chip.js';
import {
  useAcknowledgeRun,
  useAttentionRuns,
  useOverviewStats,
  useRecentRuns,
  useWaitingApprovals,
} from '../hooks/use-overview.js';
import { useAiUsageNav, useBootFlagsQuery, useSpendAnomaliesGate } from '../hooks/use-profile.js';
import { ForecastSummary } from './ai-forecast-panel.js';
import { GettingStartedPanel } from './getting-started-panel.js';
import { CountUp } from '../motion/count-up.js';
import { useChangeFlash } from '../motion/use-change-flash.js';
import { useOpenSpendAnomalies } from './spend-anomaly-panel.js';
import { PageHeader } from '../components/page-header.js';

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
 * (REQ-357), or says "updated" under reduced motion. Only the first reveal counts up.
 */
function Tile(props: {
  label: string;
  /** Null while unknown. */
  value: string | null;
  clock: Clock;
  children: ReactNode;
  detail?: ReactNode;
}): JSX.Element {
  const { value } = props;
  const { stamp, since } = props.clock;
  // Only a poll's change is news: the value it replaces must itself have been fetched since the
  // range was shown, so cached numbers and the first read after them just appear. A new range
  // or a failed read remounts the tiles (Tiles' key), which clears any "updated" mark too.
  const [seen, setSeen] = useState({ value, stamp, changes: 0 });
  if (seen.value !== value || seen.stamp !== stamp) {
    const news =
      seen.value !== null && value !== null && seen.value !== value && seen.stamp > since;
    setSeen({ value, stamp, changes: seen.changes + (news ? 1 : 0) });
  }
  const { ref, updated } = useChangeFlash<HTMLDivElement>(String(seen.changes));
  return (
    <div
      ref={ref}
      className="grid content-start gap-1 rounded-control border border-border bg-surface p-3 shadow-card"
    >
      <dt className="label-caps text-fg-muted">{props.label}</dt>
      <dd className="m-0 font-mono text-2xl font-medium tabular-nums [&_a]:text-fg">
        {props.children}
      </dd>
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
/** When the shown numbers were fetched, and what this range already had when it was shown. */
interface Clock {
  stamp: number;
  since: number;
}

function Tiles(props: {
  stats: Stats | undefined;
  range: OverviewRange;
  clock: Clock;
  /** The visit's first numbers count up once (ADR-0013); a later range just shows them. */
  countUp: boolean;
}): JSX.Element {
  const { stats, range, clock, countUp } = props;
  const count = (n: number): JSX.Element => (
    <CountUp value={n} format={(v) => COUNT.format(v)} run={countUp} />
  );
  const failed = stats?.runs.by_status.failed;
  return (
    <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2">
      <Tile
        label="Runs"
        value={stats === undefined ? null : String(stats.runs.total)}
        clock={clock}
      >
        {stats === undefined ? (
          <Unknown />
        ) : (
          <a href={runsHref(range)}>
            {count(stats.runs.total)}
            <span className="visually-hidden"> runs, open the list</span>
          </a>
        )}
      </Tile>
      <Tile
        label="Success rate"
        value={stats === undefined ? null : String(stats.success_rate)}
        clock={clock}
        detail="Of runs that ended"
      >
        {stats === undefined ? <Unknown /> : formatRate(stats.success_rate)}
      </Tile>
      <Tile label="Failed" value={failed === undefined ? null : String(failed)} clock={clock}>
        {failed === undefined ? (
          <Unknown />
        ) : failed === 0 ? (
          '0'
        ) : (
          <a href={runsHref(range, 'failed')} className="text-danger-text">
            {count(failed)}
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
        clock={clock}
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
        clock={clock}
        detail="Right now, whatever the range"
      >
        {stats === undefined ? (
          <Unknown />
        ) : (
          <a href={hrefFor({ name: 'approvals' })}>
            {count(stats.approvals_pending)}
            <span className="visually-hidden"> approvals waiting, open the inbox</span>
          </a>
        )}
      </Tile>
      <Tile
        label="AI tokens"
        value={stats === undefined ? null : String(stats.ai_tokens_used)}
        clock={clock}
        detail="Cost comes with the usage ledger"
      >
        {stats === undefined ? <Unknown /> : count(stats.ai_tokens_used)}
      </Tile>
    </dl>
  );
}

function RangePicker(props: { range: OverviewRange }): JSX.Element {
  return (
    // One segmented control, as in the mock-ups, rather than three separate boxes.
    <nav
      aria-label="Range"
      className="inline-flex flex-wrap gap-0.5 rounded-control border border-border-strong bg-surface p-0.5"
    >
      {OVERVIEW_RANGE_KEYS.map((key) => {
        const current = key === props.range;
        return (
          <a
            key={key}
            href={`#/${stringifySearch(overviewSearch(key))}`}
            aria-current={current ? 'true' : undefined}
            className={`rounded-control px-2 py-0.5 text-sm no-underline ${
              current ? 'bg-primary text-on-primary' : 'text-fg hover:bg-hover'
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

function RunItem(props: { run: RunSummary; now: number; children?: ReactNode }): JSX.Element {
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
      {props.children}
    </li>
  );
}

/**
 * What needs a person: the oldest approvals waiting, then runs that failed or were cancelled,
 * newest first. In production a run stays until someone acknowledges it (REQ-372); elsewhere it
 * leaves the list when it leaves the range.
 */
function Attention(props: { range: OverviewRange }): JSX.Element {
  const approvals = useWaitingApprovals();
  const boot = useBootFlagsQuery();
  // Unknown until the flags answer; a failed read keeps the range list, which every api serves.
  const acknowledgeable = boot.isPending ? undefined : boot.data?.profile === 'production';
  const runs = useAttentionRuns(props.range, acknowledgeable);
  // Open spend flags (REQ-598), only where the api serves them; a failed read is no all-clear.
  const anomalies = useOpenSpendAnomalies(useSpendAnomaliesGate(useSignedIn()));
  const acknowledge = useAcknowledgeRun();
  const announce = useAnnounce();
  const title = useRef<HTMLHeadingElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  // Where focus goes once the acknowledged run's row is gone: the next row's button, or the title.
  const focusAfter = useRef<{ gone: string; next: string | null } | null>(null);
  const waiting = approvals.data?.approvals.slice(0, ATTENTION_ROWS) ?? [];
  const ended = runs.data?.runs.slice(0, ATTENTION_ROWS) ?? [];
  const loading = approvals.isPending || boot.isPending || runs.isPending || anomalies.loading;

  useEffect(() => {
    const pending = focusAfter.current;
    if (pending === null || runs.data?.runs.some((r) => r.run_id === pending.gone) !== false)
      return;
    focusAfter.current = null;
    const target = pending.next === null ? undefined : buttons.current.get(pending.next);
    (target ?? title.current)?.focus();
  }, [runs.data]);

  function onAcknowledge(run: RunSummary): void {
    const at = ended.findIndex((r) => r.run_id === run.run_id);
    // Set before sending: the cache drops the row before this call's own callbacks run.
    focusAfter.current = {
      gone: run.run_id,
      next: (ended[at + 1] ?? ended[at - 1])?.run_id ?? null,
    };
    acknowledge.mutate(run.run_id, {
      onSuccess: () => {
        announce('acknowledge', `Acknowledged ${run.workflow_name}, run ${run.run_id}`);
      },
      onError: () => {
        focusAfter.current = null;
      },
    });
  }

  return (
    <section aria-labelledby="attention-title" className="grid gap-2">
      <h2 id="attention-title" ref={title} tabIndex={-1} className="m-0 text-base">
        Needs attention
      </h2>
      {approvals.error !== null && <ErrorBanner error={approvals.error} />}
      {runs.error !== null && <ErrorBanner error={runs.error} />}
      {acknowledge.error !== null && <ErrorBanner error={acknowledge.error} />}
      {loading && <Loading />}
      {/* Only when both lists answered: a failed one is not an all-clear. */}
      {approvals.isSuccess &&
        runs.isSuccess &&
        anomalies.clear &&
        waiting.length === 0 &&
        ended.length === 0 && (
          <p className="m-0 text-sm text-fg-muted">
            {acknowledgeable === true
              ? 'Nothing needs attention: no approval is waiting and every failed or cancelled run has been acknowledged.'
              : `Nothing needs attention: no approval is waiting and no run failed or was cancelled in the last ${OVERVIEW_RANGES[props.range].label}.`}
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
          <h3 className="m-0 text-sm font-medium">
            {acknowledgeable === true
              ? 'Failed or cancelled, not yet acknowledged, newest first'
              : 'Failed or cancelled, newest first'}
          </h3>
          <ul className="m-0 grid list-none gap-1 p-0">
            {ended.map((r) => (
              <RunItem key={r.run_id} run={r} now={runs.dataUpdatedAt}>
                {acknowledgeable === true && (
                  <Button
                    variant="ghost"
                    className="text-sm"
                    ref={(el) => {
                      if (el === null) buttons.current.delete(r.run_id);
                      else buttons.current.set(r.run_id, el);
                    }}
                    disabled={acknowledge.isPending && acknowledge.variables === r.run_id}
                    onClick={() => {
                      onAcknowledge(r);
                    }}
                  >
                    Acknowledge
                    <span className="visually-hidden">{` ${r.workflow_name}, run ${r.run_id}`}</span>
                  </Button>
                )}
              </RunItem>
            ))}
          </ul>
          <a href={runsHref(props.range, 'failed,cancelled')} className="text-sm">
            All failed or cancelled runs
          </a>
        </>
      )}
      {anomalies.view}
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
  const stamp = known === undefined ? 0 : stats.dataUpdatedAt;
  // What this range had when it was shown (a cache hit or nothing); only later reads are polls.
  const [armed, setArmed] = useState({ range, at: stamp });
  if (armed.range !== range) setArmed({ range, at: stamp });
  // Losing the numbers starts the tiles afresh, so a value back after a failed read isn't news.
  const [lost, setLost] = useState({ times: 0, known: known !== undefined });
  if (lost.known !== (known !== undefined)) {
    setLost({ times: lost.times + (known === undefined ? 1 : 0), known: known !== undefined });
  }
  // The page's first chart grows; a chart for another range fades in (REQ-357). Decided when a
  // range's chart first shows, so the prop never changes under a mounted chart.
  const [entrance, setEntrance] = useState<{ range: OverviewRange; kind: 'grow' | 'fade' } | null>(
    null,
  );
  if (known !== undefined && entrance?.range !== range) {
    setEntrance({ range, kind: entrance === null ? 'grow' : 'fade' });
  }
  return (
    <section aria-labelledby="overview-title" className="grid gap-4">
      <PageHeader
        titleId="overview-title"
        title="Overview"
        headingRef={title}
        eyebrow={`Last ${OVERVIEW_RANGES[range].label}`}
        actions={<RangePicker range={range} />}
      />
      {/* Mounted from the start, so a screen reader announces the text when it appears. */}
      <p role="status" className="m-0 text-sm text-fg-muted empty:hidden">
        {stats.isError
          ? 'The numbers for this range couldn’t load, so the tiles and chart are blank. The lists below still work.'
          : null}
      </p>
      <Tiles
        key={`${range}:${String(lost.times)}`}
        stats={known?.stats}
        range={range}
        clock={{ stamp, since: armed.range === range ? armed.at : stamp }}
        countUp={entrance?.range === range && entrance.kind === 'grow'}
      />
      {/* The chart and what needs attention side by side on a wide screen (D-2164): the list
          says which runs the chart's failures are. */}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-4">
          {known === undefined ? (
            stats.isPending && <Loading />
          ) : (
            <Suspense fallback={<Loading />}>
              <RunsChart
                key={range}
                entrance={entrance?.range === range ? entrance.kind : 'grow'}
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
        </div>
        <Attention range={range} />
      </div>
      {/* Below the numbers, so a returning team sees its runs first (D-2164). */}
      <GettingStartedPanel
        onHidden={() => {
          title.current?.focus();
        }}
      />
      {showSpend && <ForecastSummary />}
      <RecentRuns />
    </section>
  );
}
