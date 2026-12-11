import { FeatureOff } from '../components/feature-off.js';
import { useState, type JSX, type ReactNode } from 'react';
import type {
  EvalCaseChange,
  EvalRun,
  EvalRunComparison,
  EvalRunDetail,
  EvalRunSummary,
  EvalSuiteSummary,
} from '@relay/contract';
import { formatMicros } from '../app/ai-request-filter.js';
import { Button } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Kpi, KpiStrip } from '../components/kpi-strip.js';
import { Loading } from '../components/loading.js';
import { PageHeader } from '../components/page-header.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { STATUS_ICONS } from '../components/status-chip.js';
import { ICON } from '../components/icons.js';
import { Time } from '../components/time.js';
import {
  useEvalCompare,
  useEvalRun,
  useEvalRunActions,
  useEvalRuns,
  useEvalSchedule,
  useEvalSuite,
  useEvalSuites,
} from '../hooks/use-evals.js';
import { evalSuitesEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';

/** `#/ai/evals?suite=&run=`: which suite and run are open, as text so a stale one just shows 404. */
export interface AiEvalsSearch {
  suite?: string | undefined;
  run?: string | undefined;
}

/**
 * What a run calls: its route and pinned version (REQ-500 part three), else its model. A route
 * with no version yet is pinned by its first answer.
 */
export function runTarget(
  r: Pick<EvalRun, 'model' | 'route' | 'route_version'>,
  fallback: string,
): string {
  if (r.route === null) return r.model ?? fallback;
  return r.route_version === null
    ? `route ${r.route}`
    : `route ${r.route} v${String(r.route_version)}`;
}

/** The address of a suite, or of one of its runs. */
export function evalsHref(suite?: string, run?: string): string {
  const query = new URLSearchParams();
  if (suite !== undefined) query.set('suite', suite);
  if (run !== undefined) query.set('run', run);
  return query.size === 0 ? '#/ai/evals' : `#/ai/evals?${query.toString()}`;
}

const count = (n: number): string => n.toLocaleString('en-US');

/**
 * A share with one decimal, rounded down so one failure in thousands never reads as 100%;
 * whole at the ends, and a dash before any case is done.
 */
export function percent(rate: number | null): string {
  if (rate === null) return '–';
  if (rate === 0 || rate === 1) return `${String(rate * 100)}%`;
  const tenths = Math.floor(rate * 1000);
  return tenths === 0 ? '<0.1%' : `${(tenths / 10).toFixed(1)}%`;
}

const STATE_LABEL: Record<EvalRun['state'], string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** A run's state as the run chips draw it: the status colours and icon, with the words here. */
function RunState(props: { state: EvalRun['state'] }): JSX.Element {
  const Icon = STATUS_ICONS[props.state];
  return (
    <span
      className="status-badge inline-flex items-center gap-1"
      data-status={props.state}
      data-labelled=""
    >
      {Icon !== undefined && <Icon {...ICON} />}
      {STATE_LABEL[props.state]}
    </span>
  );
}

const OUTCOME_LABEL = { pass: 'Pass', fail: 'Fail', error: 'Error' } as const;

function Table(props: {
  caption: string;
  headers: readonly string[];
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="min-w-0 overflow-x-auto">
      <table role="table" className="w-full">
        {/* The panel's title says it on screen; the caption names the table for assistive tech. */}
        <caption className="visually-hidden">{props.caption}</caption>
        <thead role="rowgroup">
          <tr role="row">
            {props.headers.map((h) => (
              <th key={h} role="columnheader" scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">{props.children}</tbody>
      </table>
    </div>
  );
}

function SuiteList(props: { selected: string | undefined }): JSX.Element {
  const suites = useEvalSuites();
  let body: JSX.Element;
  if (suites.isPending) body = <Loading />;
  else if (suites.isError)
    body = <ErrorBanner error={suites.error} onRetry={() => void suites.refetch()} />;
  else if (suites.data.suites.length === 0) {
    body = (
      <EmptyState title="No eval suites yet">
        Save one with POST /ai/eval-suites/&#123;name&#125;: a prompt, an output_schema and labelled
        cases. It shows up here to run.
      </EmptyState>
    );
  } else {
    return (
      <Panel
        titleId="eval-suites-title"
        title="Eval suites"
        flush
        actions={
          <span className="font-mono text-xs text-fg-muted">
            {count(suites.data.suites.length)}
          </span>
        }
      >
        <SuiteTable suites={suites.data.suites} selected={props.selected} />
      </Panel>
    );
  }
  return (
    <Panel titleId="eval-suites-title" title="Eval suites">
      {body}
    </Panel>
  );
}

function SuiteTable(props: {
  suites: readonly EvalSuiteSummary[];
  selected: string | undefined;
}): JSX.Element {
  return (
    <Table caption="Eval suites" headers={['Suite', 'Version', 'Model', 'Cases', 'Saved']}>
      {props.suites.map((s) => (
        <tr role="row" key={s.name} className={props.selected === s.name ? 'bg-subtle' : undefined}>
          <td role="cell" className="font-mono text-xs">
            <a
              href={evalsHref(s.name)}
              aria-current={props.selected === s.name ? 'true' : undefined}
            >
              {s.name}
            </a>
          </td>
          <td role="cell" className="tabular-nums">
            {s.version}
          </td>
          <td role="cell">{s.model ?? 'default'}</td>
          <td role="cell" className="tabular-nums">
            {count(s.case_count)}
          </td>
          <td role="cell">
            <Time value={s.created_at} />
          </td>
        </tr>
      ))}
    </Table>
  );
}

/** The suite's cron schedule, read only: it is saved through the api (REQ-500). */
function ScheduleLine(props: { suite: string }): JSX.Element | null {
  const schedule = useEvalSchedule(props.suite);
  if (schedule.isPending) return null;
  if (schedule.isError) {
    return <p className="m-0 text-sm text-fg-muted">The schedule couldn’t be read.</p>;
  }
  const s = schedule.data;
  if (s === null) return <p className="m-0 text-sm text-fg-muted">Not scheduled.</p>;
  return (
    <p className="m-0 text-sm text-fg-muted">
      Scheduled <code>{s.cron}</code> ({s.timezone})
      {s.paused ? (
        ', paused.'
      ) : s.next_fire_at === null ? (
        ', with no further run.'
      ) : (
        <>
          , next <Time value={s.next_fire_at} />.
        </>
      )}
    </p>
  );
}

function SuitePanel(props: {
  name: string;
  run: string | undefined;
  onOpenRun: (id: string) => void;
}): JSX.Element {
  const suite = useEvalSuite(props.name);
  const runs = useEvalRuns(props.name);
  const { start } = useEvalRunActions(props.name);
  return (
    <>
      <Panel
        titleId="eval-suite-title"
        title={<span className="font-mono">{props.name}</span>}
        flush
        actions={
          suite.data !== undefined && (
            <Button
              disabled={start.isPending}
              onClick={() => {
                start.mutate(undefined, {
                  onSuccess: (run) => {
                    props.onOpenRun(run.id);
                  },
                });
              }}
            >
              Run version {suite.data.version}
            </Button>
          )
        }
      >
        {suite.isPending && (
          <div className={PANEL_PAD}>
            <Loading />
          </div>
        )}
        {suite.isError && (
          <div className={PANEL_PAD}>
            <ErrorBanner error={suite.error} onRetry={() => void suite.refetch()} />
          </div>
        )}
        {suite.data !== undefined && (
          <div className={`grid gap-2 ${PANEL_PAD}`}>
            <p className="m-0 text-sm text-fg-muted">
              Version {suite.data.version}, {count(suite.data.case_count)} cases, model{' '}
              {suite.data.model ?? 'the workers’ default'}.
            </p>
            <ScheduleLine suite={props.name} />
            <details>
              <summary>Prompt</summary>
              <pre className="whitespace-pre-wrap text-xs">{suite.data.prompt}</pre>
            </details>
            {start.isError && <ErrorBanner error={start.error} />}
          </div>
        )}
        {/* An unknown suite has no runs worth listing: its own error says why. */}
        {!suite.isError && runs.isPending && (
          <div className={PANEL_PAD}>
            <Loading />
          </div>
        )}
        {!suite.isError && runs.isError && (
          <div className={PANEL_PAD}>
            <ErrorBanner error={runs.error} onRetry={() => void runs.refetch()} />
          </div>
        )}
        {!suite.isError &&
          runs.data !== undefined &&
          (runs.data.runs.length === 0 ? (
            <p className={`m-0 border-t border-border text-sm ${PANEL_PAD}`}>
              No runs of this suite yet.
            </p>
          ) : (
            <div className="border-t border-border">
              <Table
                caption="Runs, newest first"
                headers={['Run', 'Version', 'Model', 'State', 'Started']}
              >
                {runs.data.runs.map((r) => (
                  <tr
                    role="row"
                    key={r.id}
                    className={props.run === r.id ? 'bg-subtle' : undefined}
                  >
                    <td role="cell" className="font-mono text-xs">
                      <a
                        href={evalsHref(props.name, r.id)}
                        aria-current={props.run === r.id ? 'true' : undefined}
                      >
                        {r.id}
                      </a>
                    </td>
                    <td role="cell" className="tabular-nums">
                      {r.suite_version}
                    </td>
                    <td role="cell">{runTarget(r, 'default')}</td>
                    <td role="cell">
                      <RunState state={r.state} />
                    </td>
                    <td role="cell">
                      <Time value={r.created_at} />
                      {r.scheduled_for !== null && (
                        <span className="text-fg-muted"> by schedule</span>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            </div>
          ))}
      </Panel>
      {props.run !== undefined && <RunPanel key={props.run} suite={props.name} id={props.run} />}
    </>
  );
}

const MAX_CONFUSION_FADE_RANK = 12;

function confusionFadeRanks(counts: readonly (readonly number[])[]): Map<string, number> {
  const cells = counts.flatMap((row, i) =>
    row.map((value, j) => ({ key: `${String(i)}:${String(j)}`, value })),
  );
  const ranks = new Map<string, number>();
  let previous: number | undefined;
  let rank = 0;
  cells
    .filter((cell) => cell.value > 0)
    .sort((a, b) => b.value - a.value)
    .forEach((cell, index) => {
      if (cell.value !== previous) {
        rank = index;
        previous = cell.value;
      }
      ranks.set(cell.key, Math.min(rank, MAX_CONFUSION_FADE_RANK));
    });
  return ranks;
}

/** A cell's share of its row as one of four tints (D-2491); 0 for an empty cell. */
export function heatLevel(n: number, rowTotal: number): 0 | 1 | 2 | 3 | 4 {
  if (n <= 0 || rowTotal <= 0) return 0;
  const share = n / rowTotal;
  return share >= 0.7 ? 4 : share >= 0.4 ? 3 : share >= 0.1 ? 2 : 1;
}

function Confusion(props: { matrix: EvalRunSummary['confusion'][number] }): JSX.Element {
  const { matrix } = props;
  const ranks = confusionFadeRanks(matrix.counts);
  const label = (l: string | null): string => (l === null ? 'other' : l);
  return (
    <Table
      caption={`Confusion for ${matrix.field}: expected by row, answered by column`}
      headers={['Expected', ...matrix.labels.map(label)]}
    >
      {matrix.labels.map((expected, i) => {
        const row = matrix.counts[i] ?? [];
        const rowTotal = row.reduce((a, b) => a + b, 0);
        return (
          <tr role="row" key={label(expected)}>
            <th role="rowheader" scope="row" className="font-mono text-xs">
              {label(expected)}
            </th>
            {row.map((n, j) => {
              const rank = ranks.get(`${String(i)}:${String(j)}`);
              const heat = heatLevel(n, rowTotal);
              return (
                <td
                  role="cell"
                  key={label(matrix.labels[j] ?? null)}
                  className={`heat-cell text-center tabular-nums${rank === undefined ? '' : ' cell-fade'}`}
                  // Data attributes, not a style prop: the CSP allows no inline style (REQ-083).
                  data-fade-rank={rank}
                  data-heat={heat === 0 ? undefined : heat}
                  data-diag={i === j ? '' : undefined}
                >
                  {count(n)}
                </td>
              );
            })}
          </tr>
        );
      })}
    </Table>
  );
}

function Results(props: { run: EvalRunDetail }): JSX.Element {
  return (
    <Table
      caption="Cases"
      headers={['Case', 'Outcome', 'Wrong fields', 'Error', 'Model', 'Tokens', 'Cost', 'Latency']}
    >
      {props.run.results.map((r) => (
        <tr role="row" key={r.case_id}>
          <td role="cell" className="font-mono text-xs">
            {r.case_id}
          </td>
          <td role="cell">
            <span
              className="status-badge inline-flex items-center"
              data-status={r.outcome === 'pass' ? 'succeeded' : 'failed'}
              data-labelled=""
            >
              {OUTCOME_LABEL[r.outcome]}
            </span>
          </td>
          <td role="cell" className="font-mono text-xs">
            {r.mismatched.join(', ')}
          </td>
          <td role="cell" className="font-mono text-xs">
            {r.error_code ?? ''}
          </td>
          <td role="cell">{r.model ?? ''}</td>
          <td role="cell" className="tabular-nums">
            {count(r.prompt_tokens + r.completion_tokens)}
          </td>
          <td role="cell" className="tabular-nums">
            {r.cost_micros === null ? 'unpriced' : formatMicros(r.cost_micros)}
          </td>
          <td role="cell" className="tabular-nums">
            {r.latency_ms === null ? '' : `${count(r.latency_ms)} ms`}
          </td>
        </tr>
      ))}
    </Table>
  );
}

const CHANGE_LABEL = {
  fixed: 'Fixed',
  broke: 'Broke',
  answer_changed: 'Answer changed',
} as const;

/** The pass-rate change in points, signed, with the same rounding as the rates. */
export function delta(d: number | null): string {
  if (d === null) return '–';
  if (d === 0) return '±0 pts';
  // Rounded to a millionth first: 3/5 - 2/5 arrives as 0.19999999999999996, which is 20 points.
  const points = Math.trunc(Math.round(Math.abs(d) * 1e6) / 1e3) / 10;
  return `${d > 0 ? '+' : '−'}${points === 0 ? '<0.1' : String(points)} pts`;
}

const answer = (side: EvalCaseChange['base']): string =>
  side.outcome === 'error'
    ? `Error${side.error_code === null ? '' : ` (${side.error_code})`}`
    : `${OUTCOME_LABEL[side.outcome]}: ${JSON.stringify(side.output)}`;

function Comparison(props: { data: EvalRunComparison }): JSX.Element {
  const { data } = props;
  const going = [data.base.state, data.head.state].some((s) => s === 'queued' || s === 'running');
  return (
    <div className="grid content-start gap-3">
      <KpiStrip>
        <Kpi label="Pass rate before / now">
          {percent(data.pass_rate.base)} / {percent(data.pass_rate.head)}
        </Kpi>
        <Kpi label="Change">
          <span
            className={
              data.pass_rate.delta === null || data.pass_rate.delta === 0
                ? undefined
                : data.pass_rate.delta > 0
                  ? 'text-success-text'
                  : 'text-danger-text'
            }
          >
            {delta(data.pass_rate.delta)}
          </span>
        </Kpi>
        <Kpi label="Fixed / broke">
          {count(data.counts.fixed)} / {count(data.counts.broke)}
        </Kpi>
        <Kpi label="Answer changed">{count(data.counts.answer_changed)}</Kpi>
      </KpiStrip>
      <p className="m-0 text-sm text-fg-muted" role="status">
        Over the {count(data.counts.compared)} cases both runs scored
        {going ? ', while a run is still going' : ''}.
      </p>
      {data.only_in_base.length + data.only_in_head.length > 0 && (
        <p className="m-0 text-sm text-fg-muted">
          Left out, scored by one run only:{' '}
          {[...data.only_in_base, ...data.only_in_head].join(', ')}.
        </p>
      )}
      {data.changes.length === 0 ? (
        <p className="m-0 text-sm">No case changed.</p>
      ) : (
        <Table caption="Changed cases" headers={['Case', 'Change', 'Before', 'Now']}>
          {data.changes.map((c) => (
            <tr role="row" key={c.case_id}>
              <td role="cell" className="font-mono text-xs">
                {c.case_id}
              </td>
              <td role="cell">{CHANGE_LABEL[c.change]}</td>
              <td role="cell" className="font-mono text-xs">
                {answer(c.base)}
              </td>
              <td role="cell" className="font-mono text-xs">
                {answer(c.head)}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

/** Pick an earlier run of the suite and see what changed since (REQ-501). */
function CompareRuns(props: { suite: string; id: string; createdAt: string }): JSX.Element | null {
  const runs = useEvalRuns(props.suite);
  const [against, setAgainst] = useState<string | null>(null);
  const compare = useEvalCompare(props.id, against);
  const started = Date.parse(props.createdAt);
  // Earlier runs only, so "before" is always the older one.
  const others = (runs.data?.runs ?? []).filter(
    (r) => r.id !== props.id && Date.parse(r.created_at) < started,
  );
  if (others.length === 0) return null;
  return (
    <section
      aria-label="Compare runs"
      className="grid content-start gap-3 border-t border-border px-4 py-3"
    >
      <label className="grid w-fit gap-1 text-sm">
        Compare with an earlier run
        <select
          className="font-sans text-sm"
          value={against ?? ''}
          onChange={(e) => {
            const v = e.currentTarget.value;
            setAgainst(v === '' ? null : v);
          }}
        >
          <option value="">None</option>
          {others.map((r) => (
            <option key={r.id} value={r.id}>
              {new Date(r.created_at).toLocaleString()}, version {r.suite_version},{' '}
              {runTarget(r, 'default model')} ({r.id})
            </option>
          ))}
        </select>
      </label>
      {against !== null && compare.isPending && <Loading />}
      {compare.isError && (
        <ErrorBanner error={compare.error} onRetry={() => void compare.refetch()} />
      )}
      {against !== null && compare.data !== undefined && <Comparison data={compare.data} />}
    </section>
  );
}

function RunPanel(props: { suite: string; id: string }): JSX.Element {
  const run = useEvalRun(props.id);
  const { cancel } = useEvalRunActions(props.suite);
  if (run.isPending) return <Loading />;
  if (run.isError) return <ErrorBanner error={run.error} onRetry={() => void run.refetch()} />;
  const { data } = run;
  if (data.suite !== props.suite) {
    return (
      <p className="m-0">
        Run <span className="font-mono">{data.id}</span> belongs to suite{' '}
        <a href={evalsHref(data.suite, data.id)}>{data.suite}</a>.
      </p>
    );
  }
  const { summary } = data;
  const going = data.state === 'queued' || data.state === 'running';
  return (
    <Panel
      titleId="eval-run-title"
      title={<span className="font-mono">{data.id}</span>}
      flush
      actions={
        <>
          <RunState state={data.state} />
          {going && (
            <Button
              variant="secondary"
              disabled={cancel.isPending}
              onClick={() => {
                cancel.mutate(data.id);
              }}
            >
              Cancel run
            </Button>
          )}
        </>
      }
    >
      <div className={`grid gap-3 ${PANEL_PAD}`}>
        <p className="m-0 text-sm" role="status">
          {STATE_LABEL[data.state]}: {count(summary.done)} of {count(summary.total)} cases done.
          {data.error !== null && ` ${data.error.message} (${data.error.code}).`}
        </p>
        {cancel.isError && <ErrorBanner error={cancel.error} />}
        <KpiStrip>
          <Kpi label="Pass rate" spark={<PassBar rate={summary.pass_rate} />}>
            {percent(summary.pass_rate)}
          </Kpi>
          <Kpi label="Pass / fail / error">
            {count(summary.passed)} / {count(summary.failed)} / {count(summary.errored)}
          </Kpi>
          <Kpi label="Cost">{formatMicros(summary.cost_micros)}</Kpi>
          <Kpi label="Tokens in / out">
            {count(summary.tokens.prompt)} / {count(summary.tokens.completion)}
          </Kpi>
          <Kpi label="Latency p50 / p95">
            {summary.latency_ms === null
              ? '–'
              : `${count(summary.latency_ms.p50)} / ${count(summary.latency_ms.p95)} ms`}
          </Kpi>
        </KpiStrip>
        {summary.unpriced > 0 && (
          <p className="m-0 text-sm text-fg-muted">
            {count(summary.unpriced)} cases had no price for their model, so the cost leaves them
            out.
          </p>
        )}
      </div>
      {summary.confusion.length > 0 && (
        <div className="grid gap-4 border-t border-border px-4 py-3 xl:grid-cols-2">
          {summary.confusion.map((m) => (
            <figure key={m.field} className="m-0 grid min-w-0 content-start gap-2">
              <figcaption className="label-caps text-fg-muted">
                {m.field}: what it picked against the label
              </figcaption>
              <Confusion matrix={m} />
              <p className="m-0 text-xs text-fg-muted">
                Rows are the label, columns the answer. The diagonal is right.
              </p>
            </figure>
          ))}
        </div>
      )}
      {data.results.length > 0 && (
        <div className="border-t border-border">
          <Results run={data} />
        </div>
      )}
      <CompareRuns suite={props.suite} id={data.id} createdAt={data.created_at} />
    </Panel>
  );
}

/** The pass rate as a bar, green from 95% and amber below, as the preview's suite rows. */
function PassBar(props: { rate: number | null }): JSX.Element | null {
  if (props.rate === null) return null;
  const width = Math.max(0, Math.min(100, props.rate * 100));
  return (
    <svg
      aria-hidden="true"
      className="mt-1.5 block h-1.5 w-full"
      viewBox="0 0 100 2"
      preserveAspectRatio="none"
    >
      <rect width="100" height="2" className="fill-subtle" />
      <rect
        width={width}
        height="2"
        className={props.rate >= 0.95 ? 'fill-success-solid' : 'fill-warning-solid'}
      />
    </svg>
  );
}

/**
 * `#/ai/evals` for a signed-in session (REQ-283 part three): the workspace's eval suites, a
 * suite's runs, and one run's scores, read while it runs. Off, it says so and calls nothing, as
 * the routes are 404 then.
 */
export function AiEvalsPage(props: {
  search: AiEvalsSearch;
  onChange: (search: AiEvalsSearch) => void;
}): JSX.Element {
  const flags = useBootFlagsQuery();
  const { suite, run } = props.search;
  return (
    <section aria-labelledby="ai-evals-title" className="grid min-w-0 content-start gap-4">
      <PageHeader titleId="ai-evals-title" title="AI evals" eyebrow="AI · Labelled cases" />
      <p className="m-0 -mt-2 max-w-prose text-sm text-fg-muted">
        Score a prompt against labelled cases: each case runs the way an AI step would, and its
        answer is checked field by field.
      </p>
      {flags.isPending ? (
        <Loading />
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : evalSuitesEnabled(flags.data) ? (
        <>
          <SuiteList selected={suite} />
          {suite !== undefined && (
            <SuitePanel
              key={suite}
              name={suite}
              run={run}
              onOpenRun={(id) => {
                props.onChange({ suite, run: id });
              }}
            />
          )}
        </>
      ) : (
        <FeatureOff
          name="Evals"
          what="Suites of saved cases that score an AI step's answers, so a prompt or model change shows what it breaks."
        >
          The AI evals page is off. It needs the production profile with RELAY_EVAL_SUITES on.
        </FeatureOff>
      )}
    </section>
  );
}
