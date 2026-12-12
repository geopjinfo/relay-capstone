import { lazy, Suspense, useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { Approval, RunSummary, Stats } from '@relay/contract';
import {
  fillColumns,
  OVERVIEW_RANGE_KEYS,
  type Column,
  OVERVIEW_RANGES,
  overviewSearch,
  type OverviewRange,
} from '../app/overview-range.js';
import { useAnnounce } from '../app/announcer.js';
import { hrefFor } from '../app/router.js';
import { useSignedIn } from '../app/use-signed-in.js';
import { useView } from '../app/view.js';
import { explainRunError } from '../copy/errors.js';
import { stringifySearch } from '../app/search.js';
import { formatRate } from '../app/workflow-stats.js';
import { Button, buttonClass } from '../components/button.js';
import { Duration } from '../components/duration.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { RelativeTime } from '../components/relative-time.js';
import { STATUS_ICONS, StatusChip } from '../components/status-chip.js';
import { CircleDot, ICON } from '../components/icons.js';
import {
  useAcknowledgeRun,
  useAttentionRuns,
  useOverviewStats,
  usePreviousStats,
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
import { Spark } from '../components/spark.js';
import { Panel, PANEL_LIST, PANEL_PAD, PANEL_ROW } from '../components/panel.js';

/** A sub-list's heading inside a flush panel. */
const SUBHEAD = 'm-0 px-4 pt-3 pb-1 label-caps text-fg-muted';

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
  /** The range's trend under the number. */
  spark?: ReactNode;
  /** The change against the window before (D-2285). */
  change?: ReactNode;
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
      // Joined tiles (D-2283): each draws its top and left hairline and sits a pixel up and left,
      // so the strip's own border hides the outer ones whichever way the row wraps.
      className="-mt-px -ml-px grid content-start gap-1 border-t border-l border-border px-4 pt-3.5 pb-3"
    >
      <dt className="label-caps text-fg-muted">{props.label}</dt>
      <dd className="m-0 font-mono text-2xl font-medium tabular-nums [&_a]:text-fg">
        {props.children}
      </dd>
      {updated && <dd className="m-0 text-xs text-fg-muted">updated</dd>}
      {props.change !== undefined && props.change !== null && (
        <dd className="m-0 truncate font-mono text-xs text-fg-muted">{props.change}</dd>
      )}
      {props.detail !== undefined && <dd className="m-0 text-xs text-fg-muted">{props.detail}</dd>}
      {props.spark !== undefined && <dd className="m-0">{props.spark}</dd>}
    </div>
  );
}

/** Each bucket's share of ended runs that succeeded; a bucket with none keeps the last share. */
function successRates(columns: readonly Column[]): number[] {
  const rate = (c: Column): number | null => {
    const ended = c.by_status.succeeded + c.by_status.failed + c.by_status.cancelled;
    return ended === 0 ? null : c.by_status.succeeded / ended;
  };
  // Starts from the first bucket that has one, so an empty start isn't drawn as 100%; a range
  // with no ended run draws no line at all.
  const first = columns.map(rate).find((r) => r !== null);
  if (first === undefined) return [];
  let last = first;
  return columns.map((c) => {
    last = rate(c) ?? last;
    return last;
  });
}

/**
 * Percent change. From nothing to something has no percentage, so it is "from 0"; nothing to
 * nothing is no change.
 */
function percentChange(now: number, before: number): number | 'from_zero' {
  if (before === 0) return now === 0 ? 0 : 'from_zero';
  return ((now - before) / before) * 100;
}

const CHANGE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

/**
 * A tile's change against the window before (D-2285): an arrow and the size, green when it
 * moved the good way and red when it moved the bad way, then what it is compared with. The
 * arrow is hidden from screen readers, who hear "up" or "down" instead; colour is never the
 * only cue, since the arrow and the words carry the direction too.
 */
function Change(props: {
  delta: number | 'from_zero';
  unit: string;
  good: 'up' | 'down';
  versus: string;
}): JSX.Element {
  const { delta } = props;
  const amount = delta === 'from_zero' ? null : CHANGE.format(Math.abs(delta));
  if (amount === '0') return <>no change {props.versus}</>;
  const size = amount === null ? 'from 0' : `${amount}${props.unit}`;
  const up = delta === 'from_zero' || delta > 0;
  const good = up === (props.good === 'up');
  return (
    <>
      <span
        data-change={good ? 'good' : 'bad'}
        className={good ? 'text-success-text' : 'text-danger-text'}
      >
        <span aria-hidden="true">{up ? '▲' : '▼'} </span>
        <span className="visually-hidden">{up ? 'up ' : 'down '}</span>
        {size}
      </span>{' '}
      {props.versus}
    </>
  );
}

/**
 * The page's headline, as in the app preview (D-2285): what waits on people and what failed,
 * in one sentence, with the counts in the status colours. A plain paragraph under the h1, so
 * the page keeps its "Overview" heading.
 */
function Lead(props: { stats: Stats; range: OverviewRange }): JSX.Element {
  const waiting = props.stats.approvals_pending;
  const failed = props.stats.runs.by_status.failed;
  return (
    <p data-lead="" className="m-0 -mt-2 text-lg font-semibold text-pretty">
      {waiting === 0 ? (
        'No approval waits for a decision. '
      ) : (
        <>
          <span className="text-status-waiting-approval-fg">
            {COUNT.format(waiting)} {waiting === 1 ? 'approval waits' : 'approvals wait'}
          </span>{' '}
          for a decision.{' '}
        </>
      )}
      {failed === 0 ? (
        `No run failed in the last ${OVERVIEW_RANGES[props.range].label}.`
      ) : (
        <>
          <span className="text-danger-text">
            {COUNT.format(failed)} {failed === 1 ? 'run' : 'runs'} failed
          </span>{' '}
          in the last {OVERVIEW_RANGES[props.range].label}.
        </>
      )}
    </p>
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
  /** The chart's columns, for the tiles' trend lines; empty while unknown. */
  columns: readonly Column[];
  /** The same numbers for the window before, when known. */
  previous: Stats | null;
  range: OverviewRange;
  clock: Clock;
  /** The visit's first numbers count up once (ADR-0013); a later range just shows them. */
  countUp: boolean;
}): JSX.Element {
  const { stats, range, clock, countUp, columns, previous } = props;
  const totals = columns.map((c) => c.total);
  const failures = columns.map((c) => c.by_status.failed);
  const rates = successRates(columns);
  // Short, so the line fits a tile on one row, as in the preview: "vs prior 24h".
  const versus = `vs prior ${OVERVIEW_RANGES[range].short}`;
  const before = stats === undefined ? null : previous;
  const count = (n: number): JSX.Element => (
    <CountUp value={n} format={(v) => COUNT.format(v)} run={countUp} />
  );
  const failed = stats?.runs.by_status.failed;
  return (
    <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(10.5rem,1fr))] overflow-hidden rounded-control border border-border bg-surface shadow-card">
      <Tile
        label="Runs"
        value={stats === undefined ? null : String(stats.runs.total)}
        clock={clock}
        spark={<Spark values={totals} />}
        change={
          before !== null &&
          stats !== undefined && (
            <Change
              delta={percentChange(stats.runs.total, before.runs.total)}
              unit="%"
              good="up"
              versus={versus}
            />
          )
        }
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
        spark={<Spark values={rates} tone="success" />}
        change={
          before !== null &&
          stats?.success_rate != null &&
          before.success_rate !== null && (
            <Change
              delta={(stats.success_rate - before.success_rate) * 100}
              unit=" pt"
              good="up"
              versus={versus}
            />
          )
        }
      >
        {stats === undefined ? <Unknown /> : formatRate(stats.success_rate)}
      </Tile>
      <Tile
        label="Failed"
        value={failed === undefined ? null : String(failed)}
        clock={clock}
        spark={<Spark values={failures} tone="danger" />}
        change={
          before !== null &&
          failed !== undefined && (
            <Change
              delta={percentChange(failed, before.runs.by_status.failed)}
              unit="%"
              good="down"
              versus={versus}
            />
          )
        }
      >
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

/** A list row's icon square in its status colours (D-2285); literal classes for Tailwind. */
const QUEUED_TONE = 'bg-status-queued-bg text-status-queued-fg';
const ICON_TONE: Readonly<Record<string, string>> = {
  queued: QUEUED_TONE,
  running: 'bg-status-running-bg text-status-running-fg',
  waiting_approval: 'bg-status-waiting-approval-bg text-status-waiting-approval-fg',
  succeeded: 'bg-status-succeeded-bg text-status-succeeded-fg',
  failed: 'bg-status-failed-bg text-status-failed-fg',
  cancelled: 'bg-status-cancelled-bg text-status-cancelled-fg',
};

/**
 * One row of a panel list, laid out like the app preview's (D-2285): a status-coloured icon
 * square, the title over a muted line, and the status chip (and any action) at the far end.
 * The icon repeats the chip, so it is hidden from screen readers.
 */
function ListRow(props: {
  status: string;
  title: ReactNode;
  sub: ReactNode;
  action?: ReactNode;
}): JSX.Element {
  const Icon = STATUS_ICONS[props.status] ?? CircleDot;
  return (
    <li
      data-row=""
      className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 ${PANEL_ROW}`}
    >
      <span
        aria-hidden="true"
        className={`row-span-2 grid size-7 place-items-center rounded-control ${ICON_TONE[props.status] ?? QUEUED_TONE}`}
      >
        <Icon {...ICON} size={16} />
      </span>
      <span className="min-w-0 font-medium">{props.title}</span>
      <span className="justify-self-end">
        <StatusChip status={props.status} labelled />
      </span>
      <span className="col-start-2 min-w-0 text-xs text-fg-muted">{props.sub}</span>
      {props.action !== undefined && <span className="justify-self-end">{props.action}</span>}
    </li>
  );
}

function ApprovalItem(props: { approval: Approval; now: number }): JSX.Element {
  const { approval, now } = props;
  const context = approval.message || approval.id;
  return (
    <ListRow
      status="waiting_approval"
      title={
        <a href={approvalHref(approval.id)}>
          {approval.message === '' ? approval.id : approval.message}
        </a>
      }
      sub={
        <>
          {approval.workflow_id}, waiting since{' '}
          <RelativeTime value={approval.created_at} now={now} />. Approve or reject to let the run
          go on.
        </>
      }
      action={
        <a href={approvalHref(approval.id)} className={buttonClass('secondary', 'text-sm')}>
          Review<span className="visually-hidden"> {context}</span>
        </a>
      }
    />
  );
}

function RunItem(props: {
  run: RunSummary;
  now: number;
  openAction?: boolean;
  children?: ReactNode;
}): JSX.Element {
  const { run, now } = props;
  const simple = useView() === 'simple';
  const href = hrefFor({ name: 'run', runId: run.run_id });
  const action =
    props.children !== undefined && props.children !== false && props.children !== null ? (
      props.children
    ) : props.openAction === true ? (
      <a href={href} className={buttonClass('secondary', 'text-sm')}>
        Open run
        <span className="visually-hidden">
          {' '}
          {run.workflow_name}, run {run.run_id}
        </span>
      </a>
    ) : undefined;
  return (
    <ListRow
      status={run.status}
      title={<a href={href}>{run.workflow_name}</a>}
      sub={
        <>
          <span className="font-mono">{run.run_id}</span>
          {' · '}
          {/* The engine's message can read "limits.max_steps (12)", so Simple gives the plain title. */}
          {run.error === null
            ? null
            : simple
              ? explainRunError(run.error.code).title
              : run.error.message}
          {run.error !== null && ', '}
          <RelativeTime value={run.created_at} now={now} />
        </>
      }
      action={action}
    />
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
    <Panel
      titleId="attention-title"
      title="Needs attention"
      titleRef={title}
      flush
      actions={
        waiting.length + ended.length > 0 && (
          <span className="font-mono text-xs text-fg-muted tabular-nums">
            {waiting.length + ended.length}
            <span className="visually-hidden"> shown</span>
          </span>
        )
      }
    >
      {approvals.error !== null && <ErrorBanner error={approvals.error} />}
      {runs.error !== null && <ErrorBanner error={runs.error} />}
      {acknowledge.error !== null && <ErrorBanner error={acknowledge.error} />}
      {loading && (
        <div className={PANEL_PAD}>
          <Loading />
        </div>
      )}
      {/* Only when both lists answered: a failed one is not an all-clear. */}
      {approvals.isSuccess &&
        runs.isSuccess &&
        anomalies.clear &&
        waiting.length === 0 &&
        ended.length === 0 && (
          <p className={`m-0 text-sm text-fg-muted ${PANEL_PAD}`}>
            {acknowledgeable === true
              ? 'Nothing needs attention: no approval is waiting and every failed or cancelled run has been acknowledged.'
              : `Nothing needs attention: no approval is waiting and no run failed or was cancelled in the last ${OVERVIEW_RANGES[props.range].label}.`}
          </p>
        )}
      {waiting.length > 0 && (
        <>
          <h3 className={SUBHEAD}>Approvals waiting, oldest first</h3>
          <ul className={PANEL_LIST}>
            {waiting.map((a) => (
              <ApprovalItem key={a.id} approval={a} now={approvals.dataUpdatedAt} />
            ))}
          </ul>
          <a href={hrefFor({ name: 'approvals' })} className={`block text-sm ${PANEL_PAD}`}>
            All approvals waiting
          </a>
        </>
      )}
      {ended.length > 0 && (
        <>
          <h3 className={SUBHEAD}>
            {acknowledgeable === true
              ? 'Failed or cancelled, not yet acknowledged, newest first'
              : 'Failed or cancelled, newest first'}
          </h3>
          <ul className={PANEL_LIST}>
            {ended.map((r) => (
              <RunItem
                key={r.run_id}
                run={r}
                now={runs.dataUpdatedAt}
                openAction={acknowledgeable !== true}
              >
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
          <a
            href={runsHref(props.range, 'failed,cancelled')}
            className={`block text-sm ${PANEL_PAD}`}
          >
            All failed or cancelled runs
          </a>
        </>
      )}
      {anomalies.view}
    </Panel>
  );
}

function RecentRuns(): JSX.Element {
  const recent = useRecentRuns();
  const rows = recent.data?.runs.slice(0, RECENT_ROWS) ?? [];
  return (
    <Panel titleId="recent-title" title="Recent runs" flush>
      {recent.isPending && (
        <div className={PANEL_PAD}>
          <Loading />
        </div>
      )}
      {recent.error !== null && <ErrorBanner error={recent.error} />}
      {recent.isSuccess && rows.length === 0 && (
        <div className={PANEL_PAD}>
          <EmptyState title="No runs yet">
            Publish a workflow and start a run from its page, or send its webhook.
          </EmptyState>
        </div>
      )}
      {rows.length > 0 && (
        <>
          <ul className={PANEL_LIST}>
            {rows.map((r) => (
              <RunItem key={r.run_id} run={r} now={recent.dataUpdatedAt} />
            ))}
          </ul>
          <a
            href={hrefFor({ name: 'runs', workflowId: null })}
            className={`block border-t border-border text-sm ${PANEL_PAD}`}
          >
            All runs
          </a>
        </>
      )}
    </Panel>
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
  const stats = useOverviewStats(range);
  // After a failed poll the old numbers stay cached, but the page no longer vouches for them.
  const known = stats.data !== undefined && !stats.isError ? stats.data : undefined;
  const shownRange = known?.range ?? range;
  const { bucket, label } = OVERVIEW_RANGES[shownRange];
  const previous = usePreviousStats(shownRange, known?.now ?? null);
  const chartLabel = `Runs created in the last ${label}, per ${bucket}`;
  // Only where the usage page is linked: a signed-in session in production with the ledger on.
  const showSpend = useAiUsageNav(useSignedIn());
  const title = useRef<HTMLHeadingElement>(null);
  // The chart grows on its first reveal only; after the range changes, a new chart fades in.
  const stamp = known === undefined ? 0 : stats.dataUpdatedAt;
  // What this range had when it was shown (a cache hit or nothing); only later reads are polls.
  const [armed, setArmed] = useState({ range: shownRange, at: stamp });
  if (armed.range !== shownRange) setArmed({ range: shownRange, at: stamp });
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
  if (known !== undefined && entrance?.range !== shownRange) {
    setEntrance({ range: shownRange, kind: entrance === null ? 'grow' : 'fade' });
  }
  // The last column holds whichever is later, the api's window end or this clock, so runs a
  // slower client clock hasn't reached yet still have a column.
  const columns =
    known === undefined
      ? []
      : fillColumns(
          known.stats.series,
          known.stats.from,
          Math.max(known.now, Date.parse(known.stats.to) - 1),
          bucket,
        );
  return (
    <section aria-labelledby="overview-title" className="grid gap-4">
      <PageHeader
        titleId="overview-title"
        title="Overview"
        headingRef={title}
        eyebrow={`Last ${OVERVIEW_RANGES[range].label}`}
        actions={<RangePicker range={range} />}
      />
      {known !== undefined && <Lead stats={known.stats} range={shownRange} />}
      {/* Mounted from the start, so a screen reader announces the text when it appears. */}
      <p role="status" className="m-0 text-sm text-fg-muted empty:hidden">
        {stats.isError
          ? 'The numbers for this range couldn’t load, so the tiles and chart are blank. The lists below still work.'
          : null}
      </p>
      <Tiles
        key={`${shownRange}:${String(lost.times)}`}
        stats={known?.stats}
        range={shownRange}
        clock={{ stamp, since: armed.range === shownRange ? armed.at : stamp }}
        countUp={entrance?.range === shownRange && entrance.kind === 'grow'}
        columns={columns}
        previous={previous.data ?? null}
      />
      {/* The chart and what needs attention side by side on a wide screen (D-2164): the list
          says which runs the chart's failures are. */}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-4 rounded-control border border-border bg-surface p-4">
          {known === undefined ? (
            stats.isPending && <Loading />
          ) : (
            <Suspense fallback={<Loading />}>
              <RunsChart
                key={shownRange}
                entrance={entrance?.range === shownRange ? entrance.kind : 'grow'}
                label={chartLabel}
                bucket={bucket}
                columns={columns}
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
