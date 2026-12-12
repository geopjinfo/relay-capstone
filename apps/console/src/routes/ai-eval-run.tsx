import { useEffect, useRef, useState, type JSX } from 'react';
import type {
  EvalCaseChange,
  EvalRunComparison,
  EvalRunDetail,
  EvalRunSummary,
} from '@relay/contract';
import { formatMicros } from '../app/ai-request-filter.js';
import { useAnnounce } from '../app/announcer.js';
import { Button } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Kpi, KpiStrip } from '../components/kpi-strip.js';
import { Loading } from '../components/loading.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { useEvalCompare, useEvalRun, useEvalRunActions, useEvalRuns } from '../hooks/use-evals.js';
import {
  CARD_CELL,
  CARD_ROW,
  count,
  displayedTenths,
  evalsHref,
  LoadOlderRuns,
  OUTCOME_LABEL,
  PassBar,
  percent,
  retryUnlessRefused,
  RunState,
  runTarget,
  STATE_LABEL,
  Table,
  useLoadOlderRuns,
} from './ai-evals-parts.js';

// One eval run's view on `#/ai/evals?suite=&run=`: scores, confusion, results and the compare picker.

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
      cards
    >
      {props.run.results.map((r) => (
        <tr role="row" key={r.case_id} className={CARD_ROW}>
          <td role="cell" data-label="Case" className={`${CARD_CELL} font-mono text-xs`}>
            {r.case_id}
          </td>
          <td role="cell" data-label="Outcome" className={CARD_CELL}>
            <span
              className="status-badge inline-flex items-center"
              data-status={r.outcome === 'pass' ? 'succeeded' : 'failed'}
              data-labelled=""
            >
              {OUTCOME_LABEL[r.outcome]}
            </span>
          </td>
          <td role="cell" data-label="Wrong fields" className={`${CARD_CELL} font-mono text-xs`}>
            {r.mismatched.join(', ')}
          </td>
          <td role="cell" data-label="Error" className={`${CARD_CELL} font-mono text-xs`}>
            {r.error_code ?? ''}
          </td>
          <td role="cell" data-label="Model" className={CARD_CELL}>
            {r.model ?? ''}
          </td>
          <td role="cell" data-label="Tokens" className={`${CARD_CELL} tabular-nums`}>
            {count(r.prompt_tokens + r.completion_tokens)}
          </td>
          <td role="cell" data-label="Cost" className={`${CARD_CELL} tabular-nums`}>
            {r.cost_micros === null ? 'unpriced' : formatMicros(r.cost_micros)}
          </td>
          <td role="cell" data-label="Latency" className={`${CARD_CELL} tabular-nums`}>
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

/** The change between the two rates as the tiles show them, in tenths of a point; null if either is unset. */
export function changeTenths(base: number | null, head: number | null): number | null {
  return base === null || head === null ? null : displayedTenths(head) - displayedTenths(base);
}

/** Which way the tiles moved; a 0% tile against a "<0.1%" one moved by under a tenth. */
export function changeSign(base: number | null, head: number | null): -1 | 0 | 1 | null {
  const t = changeTenths(base, head);
  if (t === null || base === null || head === null) return null;
  if (t !== 0) return t > 0 ? 1 : -1;
  if (base === 0 && head > 0) return 1;
  return head === 0 && base > 0 ? -1 : 0;
}

/** The pass-rate change in points, signed: always the difference of the two tiles (D-2975). */
export function delta(base: number | null, head: number | null): string {
  const t = changeTenths(base, head);
  const sign = changeSign(base, head);
  if (t === null || sign === null) return '–';
  if (sign === 0) return '±0 pts';
  return `${sign > 0 ? '+' : '−'}${t === 0 ? '<0.1' : String(Math.abs(t) / 10)} pts`;
}

const answer = (side: EvalCaseChange['base']): string =>
  side.outcome === 'error'
    ? `Error${side.error_code === null ? '' : ` (${side.error_code})`}`
    : `${OUTCOME_LABEL[side.outcome]}: ${JSON.stringify(side.output)}`;

function Comparison(props: { data: EvalRunComparison }): JSX.Element {
  const { data } = props;
  const going = [data.base.state, data.head.state].some((s) => s === 'queued' || s === 'running');
  const change = changeSign(data.pass_rate.base, data.pass_rate.head);
  return (
    <div className="grid content-start gap-3">
      <KpiStrip>
        <Kpi label="Pass rate before / now">
          {percent(data.pass_rate.base)} / {percent(data.pass_rate.head)}
        </Kpi>
        <Kpi label="Change">
          <span
            className={
              change === null || change === 0
                ? undefined
                : change > 0
                  ? 'text-success-text'
                  : 'text-danger-text'
            }
          >
            {delta(data.pass_rate.base, data.pass_rate.head)}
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
  const picker = useRef<HTMLSelectElement>(null);
  const none = useRef<HTMLElement>(null);
  const [searched, setSearched] = useState(false);
  const loadMore = useLoadOlderRuns(runs, () => picker.current ?? none.current);
  const loadOlder = (): void => {
    setSearched(true);
    loadMore();
  };
  const [against, setAgainst] = useState<string | null>(null);
  const compare = useEvalCompare(props.id, against);
  const started = Date.parse(props.createdAt);
  // Earlier runs only, so "before" is always the older one.
  const others = (runs.data?.runs ?? []).filter(
    (r) => r.id !== props.id && Date.parse(r.created_at) < started,
  );
  if (runs.data === undefined && runs.isError) {
    // The suite panel shows the error itself, so this is a note, not a second alert.
    return (
      <section
        aria-label="Compare runs"
        className="grid content-start gap-2 border-t border-border px-4 py-3"
      >
        <p className="m-0 text-sm text-fg-muted">
          The suite’s runs couldn’t be read, so there are no earlier runs to compare with.
        </p>
        <Button variant="secondary" className="w-fit" onClick={() => void runs.refetch()}>
          Try again
        </Button>
      </section>
    );
  }
  // Page one may hold nothing earlier while an older page does.
  if (others.length === 0 && !runs.hasNextPage) {
    // After a search through older pages the section stays, so focus has somewhere to land.
    if (!searched) return null;
    return (
      <section
        ref={none}
        tabIndex={-1}
        aria-label="Compare runs"
        className="border-t border-border px-4 py-3"
      >
        <EmptyState compact title="No earlier runs of this suite." />
      </section>
    );
  }
  return (
    <section
      aria-label="Compare runs"
      className="grid content-start gap-3 border-t border-border px-4 py-3"
    >
      <label className="grid w-fit gap-1 text-sm">
        Compare with an earlier run
        <select
          ref={picker}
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
      <LoadOlderRuns runs={runs} load={loadOlder} quiet />
      {against !== null && compare.isPending && <Loading />}
      {compare.isError && (
        <ErrorBanner error={compare.error} onRetry={() => void compare.refetch()} />
      )}
      {against !== null && compare.data !== undefined && <Comparison data={compare.data} />}
    </section>
  );
}

/** The run's state line, shown in the panel and said through the console's live region. */
function stateLine(run: EvalRunDetail): string {
  const { done, total } = run.summary;
  const error = run.error === null ? '' : ` ${run.error.message} (${run.error.code}).`;
  return `${STATE_LABEL[run.state]}: ${count(done)} of ${count(total)} cases done.${error}`;
}

export function RunPanel(props: { suite: string; id: string }): JSX.Element {
  const run = useEvalRun(props.id);
  const { cancel } = useEvalRunActions(props.suite);
  const announce = useAnnounce();
  const line = run.data?.suite === props.suite ? stateLine(run.data) : undefined;
  // The console's lasting region, not a role=status line that mounts with the panel and so
  // never says the first state. Only once read since mount: a cached line is out of date, and
  // saying it would spend the announcer's gap so the fresh one waits behind it (#1345).
  const heard = run.isFetchedAfterMount ? line : undefined;
  useEffect(() => {
    if (heard !== undefined) announce('eval-run', heard);
  }, [announce, heard]);
  if (run.isPending) return <Loading />;
  if (run.isError) {
    return (
      <ErrorBanner error={run.error} {...retryUnlessRefused(run.error, () => void run.refetch())} />
    );
  }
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
        <p className="m-0 text-sm">{line}</p>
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
