import { useState, type JSX, type SyntheticEvent } from 'react';
import type { RunSummary } from '@relay/contract';
import {
  ID_PREFIX,
  isFiltered,
  rangeStart,
  RUN_STATUS_FILTERS,
  SLOW_RUN_MS,
  RUN_TRIGGER_FILTERS,
  TIME_RANGES,
  toRunSort,
  toTimeRange,
  type RunFilter,
  type TimeRange,
} from '../app/run-filter.js';
import { useAnnounceChange } from '../app/announcer.js';
import { hrefFor } from '../app/router.js';
import { runListChange } from '../app/run-list-change.js';
import { useHeldRows } from '../app/held-rows.js';
import { Button, buttonClass } from '../components/button.js';
import { Duration } from '../components/duration.js';
import { EmptyState } from '../components/empty-state.js';
import { ConceptHelp } from '../components/concept-help.js';
import { TeachingEmptyState } from '../components/teaching-empty-state.js';
import { EMPTY_STATES } from '../copy/copy.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FacetGroup } from '../components/facet-group.js';
import { IdCell } from '../components/id-cell.js';
import { SavedViews } from '../components/saved-views.js';
import { LiveStatusChip } from '../components/live-status-chip.js';
import { Time } from '../components/time.js';
import { useRunCounts, useRunHistory } from '../hooks/use-runs.js';
import { useSavedViews } from '../hooks/use-saved-views.js';
import { TableSkeleton } from '../components/table-skeleton.js';
import { useRowEntrance } from '../motion/use-row-entrance.js';
import { useChangeFlash } from '../motion/use-change-flash.js';
import { ContextualHint } from '../components/contextual-hint.js';
import { useBootFlagsQuery } from '../hooks/use-profile.js';
import { retryLabel, retryOf } from '../app/run-retry.js';
import { stepCountsOf } from '../app/run-steps.js';
import { useView } from '../app/view.js';
import { explainRunError } from '../copy/errors.js';
import { PageHeader } from '../components/page-header.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { STATUS_SWATCH } from '../components/status-chip.js';
import { FailureGroups } from '../components/failure-groups.js';
import { useFailureRoutingOn } from '../hooks/use-failure-groups.js';
import { FILTER_LABEL } from '../components/field.js';

const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';
// A select as wide as its chosen option, so its arrow sits by the text (#662).
const SELECT = `${CONTROL} field-sizing-content`;
// Under 768 px each row is a card: cells stack, each led by its column name.
const CELL =
  'max-md:flex max-md:gap-2 max-md:border-0 max-md:py-0.5 max-md:before:w-24 ' +
  'max-md:before:shrink-0 max-md:before:text-fg-muted max-md:before:content-[attr(data-label)]';

const WINDOW_PHRASE: Readonly<Record<TimeRange, string>> = {
  '1h': 'last hour',
  '24h': 'last 24 hours',
  '7d': 'last 7 days',
  '30d': 'last 30 days',
};

// The skeleton's header, in the list's column order (D-2351); Steps only in production.
const RUN_COLUMNS = ['Status', 'Run', 'Workflow', 'Created', 'Duration', 'Trigger'];

/** The app preview's saved views above the list (D-2360): each sets the status and slow filters. */
const PRESETS = [
  { key: 'all', label: 'All runs', status: [], slow: false },
  { key: 'waiting', label: 'Waiting on people', status: ['waiting_approval'], slow: false },
  { key: 'failed', label: 'Failed', status: ['failed'], slow: false },
  { key: 'slow', label: 'Slower than 1 min', status: [], slow: true },
] as const satisfies readonly {
  key: string;
  label: string;
  status: readonly RunFilter['status'][number][];
  slow: boolean;
}[];

function presetMatches(filter: RunFilter, preset: (typeof PRESETS)[number]): boolean {
  return (
    filter.slow === preset.slow &&
    filter.status.length === preset.status.length &&
    preset.status.every((s) => filter.status.includes(s))
  );
}

/** How far the run got: a thin bar of its succeeded steps, the count in its title. */
function StepProgress(props: { total: number; succeeded: number; failed: boolean }): JSX.Element {
  const { total, succeeded } = props;
  const share = total === 0 ? 0 : (succeeded / total) * 100;
  return (
    <span
      className="inline-flex items-center gap-2"
      title={`${String(succeeded)} of ${String(total)} steps succeeded`}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 100 4"
        preserveAspectRatio="none"
        className="h-1 w-12 shrink-0"
      >
        <rect x="0" y="0" width="100" height="4" className="fill-subtle" />
        <rect
          x="0"
          y="0"
          width={share}
          height="4"
          className={props.failed ? 'fill-danger-solid' : 'fill-fg-subtle'}
        />
      </svg>
      {/* The bar's length is the cue, as in the preview; the count is for screen readers. */}
      <span className="visually-hidden">{`${String(succeeded)} of ${String(total)} steps succeeded`}</span>
    </span>
  );
}

function byDuration(rows: RunSummary[]): RunSummary[] {
  return [...rows].sort((a, b) => (b.duration_ms ?? -1) - (a.duration_ms ?? -1));
}

/** One run; a poll that changes its status flashes the row once (REQ-352). */
function RunRow(props: {
  run: RunSummary;
  now: number;
  entering: boolean;
  /** Shown by "Show N new runs": tints once as it lands (D-2270). */
  arrived: boolean;
  /** Production lists carry step counts (REQ-227), so they get the Steps column. */
  steps: boolean;
}): JSX.Element {
  const { run } = props;
  const counts = props.steps ? stepCountsOf(run) : null;
  const { ref, updated } = useChangeFlash<HTMLTableRowElement>(run.status);
  const retry = retryOf(run);
  const label = retry === null ? null : retryLabel(retry, props.now);
  const simple = useView() === 'simple';
  return (
    <tr
      role="row"
      ref={ref}
      data-arrived={props.arrived ? '' : undefined}
      className={`max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2 ${props.entering ? 'row-enter' : ''} ${props.arrived ? 'row-arrive' : ''}`}
    >
      <td role="cell" data-label="Status" className={CELL}>
        <span className="grid justify-items-start gap-0.5">
          <LiveStatusChip status={run.status} labelled />
          {updated && <span className="text-xs text-fg-muted">updated</span>}
          {/* With motion cut the tint doesn't play, so the row says it is new instead. */}
          {props.arrived && (
            <span className="hidden text-xs text-fg-muted motion-cut:inline">new</span>
          )}
          {run.error !== null &&
            (simple ? (
              // The Simple view (REQ-359) reads the error's plain title; the code is Developer.
              <span className="text-xs text-fg-muted">{explainRunError(run.error.code).title}</span>
            ) : (
              <span className="font-mono text-xs text-fg-muted">{run.error.code}</span>
            ))}
          {retry !== null && label !== null && (
            <span className="text-xs text-fg-muted">
              {`Retrying ${retry.node_id}: ${label.attempt} `}
              <time dateTime={retry.next_attempt_at} title={`${retry.next_attempt_at} (UTC)`}>
                {label.when}
              </time>
            </span>
          )}
        </span>
      </td>
      <td role="cell" data-label="Run" className={`${CELL} md:whitespace-nowrap`}>
        {simple ? (
          // The Simple view (REQ-359) keeps ids out of sight; the link's name still carries it.
          <a href={hrefFor({ name: 'run', runId: run.run_id })}>
            Open run<span className="visually-hidden"> {run.run_id}</span>
          </a>
        ) : (
          <IdCell id={run.run_id} href={hrefFor({ name: 'run', runId: run.run_id })} />
        )}
      </td>
      <td role="cell" data-label="Workflow" className={CELL}>
        <span className="grid">
          <span className="font-medium">{run.workflow_name}</span>
          {!simple && (
            <span className="font-mono text-xs text-fg-muted md:whitespace-nowrap">
              {run.workflow_id}
            </span>
          )}
        </span>
      </td>
      {/* The time may wrap under its date, so the Steps column fits beside the facets at 1440. */}
      <td role="cell" data-label="Created" className={CELL}>
        <Time value={run.created_at} />
      </td>
      <td
        role="cell"
        data-label="Duration"
        className={`${CELL} md:text-right md:whitespace-nowrap`}
      >
        <Duration ms={run.duration_ms} />
      </td>
      <td role="cell" data-label="Trigger" className={`${CELL} md:whitespace-nowrap`}>
        <span className="rounded-control border border-border px-1.5 py-px font-mono text-xs text-fg-muted">
          {run.trigger_type}
        </span>
      </td>
      {props.steps && (
        <td role="cell" data-label="Steps" className={`${CELL} md:whitespace-nowrap`}>
          {counts !== null && (
            <StepProgress
              total={counts.total}
              succeeded={counts.succeeded}
              failed={run.status === 'failed'}
            />
          )}
        </td>
      )}
    </tr>
  );
}

/**
 * Failure groups count every failed run in the window for at most one workflow (REQ-238), so
 * they show only when the list asks for exactly that: failed status and no other filter.
 */
function groupable(filter: RunFilter): boolean {
  return (
    filter.status.length === 1 &&
    filter.status[0] === 'failed' &&
    filter.trigger === null &&
    (filter.idPrefix ?? '') === '' &&
    !filter.retrying &&
    !filter.slow
  );
}

/**
 * The v2 runs list for a signed-in session (REQ-246): status and trigger facets with counts
 * for the time range, an id search, a created-time range, sort, saved views and load more,
 * every filter in the URL. Remounted for each filter set, so the window's start and the
 * frozen pages belong to one query.
 */
export function RunsExplorer(props: {
  filter: RunFilter;
  /** The filters as a URL query (`?…`), empty when none. */
  query: string;
  onChange: (filter: RunFilter) => void;
}): JSX.Element {
  const { onChange } = props;
  // Only the production api reads the retrying and slow filters (REQ-369, REQ-227); elsewhere a
  // link's flag is moot.
  const boot = useBootFlagsQuery();
  const production = boot.data?.profile === 'production';
  const failureRouting = useFailureRoutingOn();
  // The duration filter has no index of its own, so the slow view always gets a window, a
  // hand-written link included (D-2360).
  const filter = !production
    ? { ...props.filter, retrying: false, slow: false }
    : props.filter.slow && props.filter.range === null
      ? { ...props.filter, range: '24h' as const }
      : props.filter;
  // A link asking for retrying or slow runs waits for the profile, so it never shows the whole
  // list first.
  const settled = !((props.filter.retrying || props.filter.slow) && boot.isPending);
  // The window is fixed at mount; the range itself can wait on the profile (the slow default).
  const [mountedAt] = useState(() => Date.now());
  const from = filter.range === null ? null : rangeStart(filter.range, mountedAt);
  const history = useRunHistory(
    {
      workflowId: filter.workflowId,
      status: filter.status,
      trigger: filter.trigger,
      createdFrom: from,
      idPrefix: filter.idPrefix,
      ...(filter.retrying ? { retrying: true } : {}),
      ...(filter.slow ? { minDurationMs: SLOW_RUN_MS } : {}),
    },
    settled,
  );
  // GET /stats counts every workflow, so a one-workflow list shows none rather than wrong ones.
  const counts = useRunCounts(filter.workflowId === null ? from : null);
  const views = useSavedViews('relay.views.runs');
  const [q, setQ] = useState(filter.idPrefix ?? '');
  const qInvalid = q !== '' && !ID_PREFIX.test(q);

  const { first } = history;
  useAnnounceChange(
    'runs',
    first.isFetchedAfterMount ? first.data?.runs : undefined,
    runListChange,
  );
  const rows = filter.sort === 'longest' ? byDuration(history.rows) : history.rows;
  const held = useHeldRows(rows, first.data?.runs, filter.sort);
  const entering = useRowEntrance(held.visible.map((r) => r.run_id));
  const [arrived, setArrived] = useState<ReadonlySet<string>>(() => new Set());
  const showNew = (): void => {
    const shown = new Set(held.visible.map((r) => r.run_id));
    setArrived(new Set(rows.filter((r) => !shown.has(r.run_id)).map((r) => r.run_id)));
    held.reveal();
  };
  const byStatus = counts.data?.runs.by_status;
  const byTrigger: Partial<Record<string, number>> | undefined = counts.data?.runs.by_trigger;

  const search = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (qInvalid) return;
    onChange({ ...filter, idPrefix: q === '' ? null : q });
  };
  const clear = (): void => {
    onChange({
      ...filter,
      status: [],
      trigger: null,
      range: null,
      idPrefix: null,
      retrying: false,
      slow: false,
    });
  };
  const columns = production ? [...RUN_COLUMNS, 'Steps'] : RUN_COLUMNS;
  // The slow view needs production's duration filter; it is the one preset left out elsewhere.
  const presets = production ? PRESETS : PRESETS.filter((p) => !p.slow);

  // The count of the window, as the app preview's eyebrow, once /stats has it (D-2351). The
  // page remounts per filter set, so the counts always belong to this window.
  const total = filter.range === null || counts.isError ? undefined : counts.data?.runs.total;
  const eyebrow =
    filter.workflowId !== null
      ? 'One workflow'
      : total === undefined || filter.range === null
        ? 'Every workflow'
        : `${String(total)} run${total === 1 ? '' : 's'} in the ${WINDOW_PHRASE[filter.range]}`;
  return (
    <section aria-labelledby="runs-title" className="@container">
      <PageHeader
        titleId="runs-title"
        title={filter.workflowId === null ? 'Runs' : `Runs of ${filter.workflowId}`}
        eyebrow={eyebrow}
        help={<ConceptHelp term="Run" />}
      />
      <ContextualHint screen="runs" heading={() => document.getElementById('runs-title')} />
      {filter.workflowId !== null && (
        <p>
          <a href={hrefFor({ name: 'runs', workflowId: null })}>Show runs of every workflow</a>
        </p>
      )}
      <div role="group" aria-label="Views" className="mt-4 flex flex-wrap gap-1.5">
        {presets.map((preset) => {
          const on = presetMatches(filter, preset);
          return (
            <button
              key={preset.key}
              type="button"
              aria-pressed={on}
              className={`h-7 rounded-control border px-2.5 text-xs ${on ? 'border-accent bg-accent-subtle text-accent-text' : 'border-border bg-surface text-fg-muted hover:text-fg'}`}
              onClick={() => {
                onChange({
                  ...filter,
                  // Views are exclusive: Failed after the slow view drops the slow flag.
                  status: [...preset.status],
                  slow: preset.slow,
                  // The duration filter has no index of its own, so it always gets a window.
                  range: preset.slow && filter.range === null ? '24h' : filter.range,
                });
              }}
            >
              {preset.label}
            </button>
          );
        })}
      </div>
      {/*
        A filter bar above the list on a narrow page (D-2163); from 64rem of page a column
        beside it, as the app preview lays Runs out (D-2351).
      */}
      <div className="mt-4 grid gap-4 @5xl:grid-cols-[13rem_minmax(0,1fr)] @5xl:items-start @5xl:gap-6">
        <aside
          aria-label="Filters"
          className="grid content-start gap-2 border-b border-border pb-3 @5xl:gap-5 @5xl:border-b-0 @5xl:pb-0"
        >
          <FacetGroup
            layout="side"
            legend="Status"
            options={RUN_STATUS_FILTERS.map((s) => ({
              value: s,
              label: s,
              count: byStatus?.[s],
              swatch: STATUS_SWATCH[s],
            }))}
            selected={filter.status}
            onChange={(status) => {
              onChange({ ...filter, status });
            }}
          />
          <FacetGroup
            layout="side"
            legend="Trigger"
            single
            anyLabel="Any"
            options={RUN_TRIGGER_FILTERS.map((t) => ({
              value: t,
              label: t,
              count: byTrigger?.[t],
            }))}
            selected={filter.trigger === null ? [] : [filter.trigger]}
            onChange={([trigger]) => {
              onChange({ ...filter, trigger: trigger ?? null });
            }}
          />
          {production && (
            <FacetGroup
              layout="side"
              legend="Retries"
              options={[{ value: 'retrying', label: 'Has a step retrying' }]}
              selected={filter.retrying ? ['retrying'] : []}
              onChange={(picked) => {
                onChange({ ...filter, retrying: picked.includes('retrying') });
              }}
            />
          )}
          {filter.range === null ? (
            // Counts need a range; one press picks the busiest-looking one instead of a hint alone.
            <p className="m-0 text-sm text-fg-muted">
              Counts need a time range.{' '}
              <Button
                variant="link"
                onClick={() => {
                  onChange({ ...filter, range: '24h' });
                }}
              >
                Count the last 24 hours
              </Button>
            </p>
          ) : (
            <p className="m-0 text-sm text-fg-muted">
              {filter.workflowId !== null
                ? 'Counts cover every workflow, so they are left out here.'
                : counts.isError
                  ? 'Counts are unavailable right now.'
                  : `Counts: every run created in the ${TIME_RANGES[filter.range].label.toLowerCase()}. Scheduled runs have no count yet.`}
            </p>
          )}
          <SavedViews
            views={views.views}
            current={isFiltered(filter) ? props.query : ''}
            hrefOf={(query) => `#/runs${query}`}
            onSave={views.save}
            onRemove={views.remove}
            onMove={views.move}
          />
        </aside>
        <div className="grid min-w-0 content-start gap-3">
          {/* Failed runs only: their errors grouped above the list (D-2275). */}
          {failureRouting && groupable(filter) && from !== null && filter.range !== null && (
            <FailureGroups from={from} range={filter.range} workflowId={filter.workflowId} />
          )}
          <Panel
            titleId="run-list-title"
            title="Matching runs"
            flush
            actions={
              first.isSuccess && (
                <span className="font-mono text-xs text-fg-muted tabular-nums">
                  {`${String(held.visible.length)}${history.hasMore ? '+' : ''} shown`}
                </span>
              )
            }
          >
            <form
              role="search"
              aria-label="Find runs"
              onSubmit={search}
              className={`flex flex-wrap items-end gap-3 border-b border-border ${PANEL_PAD}`}
            >
              <label className={FILTER_LABEL}>
                Run ID starts with
                <input
                  className={CONTROL}
                  value={q}
                  maxLength={64}
                  spellCheck={false}
                  aria-invalid={qInvalid}
                  aria-describedby={qInvalid ? 'run-q-error' : undefined}
                  onChange={(e) => {
                    setQ(e.currentTarget.value);
                  }}
                />
              </label>
              <label className={FILTER_LABEL}>
                Created
                <select
                  className={SELECT}
                  value={filter.range ?? ''}
                  onChange={(e) => {
                    onChange({ ...filter, range: toTimeRange(e.currentTarget.value) });
                  }}
                >
                  <option value="">Any time</option>
                  {Object.entries(TIME_RANGES).map(([key, r]) => (
                    <option key={key} value={key}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className={FILTER_LABEL}>
                Sort
                <select
                  className={SELECT}
                  value={filter.sort}
                  onChange={(e) => {
                    onChange({ ...filter, sort: toRunSort(e.currentTarget.value) });
                  }}
                >
                  <option value="newest">Newest first</option>
                  <option value="longest">Longest first (loaded runs)</option>
                </select>
              </label>
              <Button type="submit" variant="secondary">
                Search
              </Button>
              {isFiltered(filter) && (
                <Button variant="link" onClick={clear}>
                  Clear filters
                </Button>
              )}
            </form>
            <div className={`grid gap-3 empty:hidden ${PANEL_PAD}`}>
              {qInvalid && (
                <p id="run-q-error" className="m-0 text-sm text-danger-text">
                  Use letters, digits, _ or - only.
                </p>
              )}
              {first.isPending && <TableSkeleton columns={columns} />}
              {first.isError && <ErrorBanner error={first.error} />}
              {first.isSuccess &&
                rows.length === 0 &&
                !isFiltered(filter) &&
                filter.workflowId === null && <TeachingEmptyState copy={EMPTY_STATES.runs} />}
              {first.isSuccess &&
                rows.length === 0 &&
                !isFiltered(filter) &&
                filter.workflowId !== null && (
                  <EmptyState
                    title="No runs of this workflow yet"
                    action={
                      <a
                        href={hrefFor({ name: 'workflow', workflowId: filter.workflowId })}
                        className={buttonClass('secondary')}
                      >
                        Open the workflow
                      </a>
                    }
                  >
                    A run starts when its trigger fires or someone presses Run now.
                  </EmptyState>
                )}
              {first.isSuccess && rows.length === 0 && isFiltered(filter) && (
                <EmptyState
                  title="No matching runs"
                  action={
                    <Button variant="secondary" onClick={clear}>
                      Clear filters
                    </Button>
                  }
                >
                  No run matches these filters.
                </EmptyState>
              )}
              {held.fresh > 0 && (
                <Button variant="secondary" className="justify-self-start" onClick={showNew}>
                  {`Show ${String(held.fresh)} new run${held.fresh === 1 ? '' : 's'}`}
                </Button>
              )}
            </div>
            {rows.length > 0 && (
              // The shell wraps anywhere for 320 px reflow (REQ-256). Beside the facets that let
              // the table shrink its columns below their words ("Queue/d", #642), so from md up
              // cells break only between words and a long id scrolls the table instead.
              <div
                className="table-scroll max-md:p-2"
                role="region"
                aria-label="Run list"
                tabIndex={0}
              >
                <table role="table" className="max-md:block md:wrap-break-word">
                  <caption className="visually-hidden">
                    {filter.sort === 'longest'
                      ? `Runs, longest first among the ${String(held.visible.length)} loaded`
                      : 'Runs, newest first'}
                  </caption>
                  <thead role="rowgroup" className="max-md:sr-only">
                    <tr role="row">
                      <th role="columnheader" scope="col">
                        Status
                      </th>
                      <th role="columnheader" scope="col">
                        Run
                      </th>
                      <th role="columnheader" scope="col">
                        Workflow
                      </th>
                      <th role="columnheader" scope="col">
                        Created
                      </th>
                      <th role="columnheader" scope="col" className="md:text-right">
                        Duration
                      </th>
                      <th role="columnheader" scope="col">
                        Trigger
                      </th>
                      {production && (
                        <th role="columnheader" scope="col">
                          Steps
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody role="rowgroup" className="max-md:grid max-md:gap-2">
                    {held.visible.map((run) => (
                      <RunRow
                        key={run.run_id}
                        run={run}
                        now={history.first.dataUpdatedAt}
                        entering={entering.has(run.run_id)}
                        arrived={arrived.has(run.run_id)}
                        steps={production}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className={`grid gap-3 border-t border-border empty:hidden ${PANEL_PAD}`}>
              {history.loadMoreError !== null && <ErrorBanner error={history.loadMoreError} />}
              {history.hasMore && (
                <Button
                  variant="secondary"
                  className="justify-self-start"
                  onClick={history.loadMore}
                  disabled={history.loadingMore}
                >
                  {history.loadingMore ? 'Loading more...' : 'Load more'}
                </Button>
              )}
            </div>
          </Panel>
        </div>
      </div>
    </section>
  );
}
