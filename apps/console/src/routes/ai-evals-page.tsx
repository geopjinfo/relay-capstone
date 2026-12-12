import { FeatureOff } from '../components/feature-off.js';
import { useRef, useState, type JSX } from 'react';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import type { EvalSuiteSummary } from '@relay/contract';
import { Button } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { PageHeader } from '../components/page-header.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { Time } from '../components/time.js';
import {
  useEvalRunActions,
  useEvalRuns,
  useEvalSchedule,
  useEvalSuite,
  useEvalSuites,
} from '../hooks/use-evals.js';
import { evalSuitesEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';
import {
  CARD_CELL,
  CARD_ROW,
  count,
  evalsHref,
  retryUnlessRefused,
  RunState,
  LoadOlderRuns,
  runTarget,
  Table,
  useLoadOlderRuns,
} from './ai-evals-parts.js';
import { RunPanel } from './ai-eval-run.js';
import { SuiteEditorPanel } from './ai-eval-suite-editor.js';

/** Saving a suite takes `workflows:write`, which these roles hold. */
const SUITE_WRITERS: ReadonlySet<string> = new Set(['editor', 'admin', 'owner']);

/** `#/ai/evals?suite=&run=`: which suite and run are open, as text so a stale one just shows 404. */
export interface AiEvalsSearch {
  suite?: string | undefined;
  run?: string | undefined;
}

function SuiteList(props: {
  selected: string | undefined;
  onNew: (() => void) | undefined;
}): JSX.Element {
  const suites = useEvalSuites();
  const newSuite = props.onNew !== undefined && (
    <Button variant="secondary" onClick={props.onNew}>
      New suite
    </Button>
  );
  let body: JSX.Element;
  if (suites.isPending) body = <Loading />;
  else if (suites.isError)
    body = (
      <ErrorBanner
        error={suites.error}
        {...retryUnlessRefused(suites.error, () => void suites.refetch())}
      />
    );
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
          <>
            <span className="font-mono text-xs text-fg-muted">
              {count(suites.data.suites.length)}
            </span>
            {newSuite}
          </>
        }
      >
        <SuiteTable suites={suites.data.suites} selected={props.selected} />
      </Panel>
    );
  }
  return (
    <Panel titleId="eval-suites-title" title="Eval suites" actions={newSuite}>
      {body}
    </Panel>
  );
}

function SuiteTable(props: {
  suites: readonly EvalSuiteSummary[];
  selected: string | undefined;
}): JSX.Element {
  return (
    <Table caption="Eval suites" headers={['Suite', 'Version', 'Model', 'Cases', 'Saved']} cards>
      {props.suites.map((s) => (
        <tr
          role="row"
          key={s.name}
          className={`${CARD_ROW}${props.selected === s.name ? ' bg-subtle' : ''}`}
        >
          <td role="cell" data-label="Suite" className={`${CARD_CELL} font-mono text-xs`}>
            <a
              href={evalsHref(s.name)}
              aria-current={props.selected === s.name ? 'true' : undefined}
            >
              {s.name}
            </a>
          </td>
          <td role="cell" data-label="Version" className={`${CARD_CELL} tabular-nums`}>
            {s.version}
          </td>
          <td role="cell" data-label="Model" className={CARD_CELL}>
            {s.model ?? 'default'}
          </td>
          <td role="cell" data-label="Cases" className={`${CARD_CELL} tabular-nums`}>
            {count(s.case_count)}
          </td>
          <td role="cell" data-label="Saved" className={CARD_CELL}>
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
  // Past pending, no data means the first read failed; a failed poll keeps the last line read.
  if (schedule.data === undefined) {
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
  onEdit: (() => void) | undefined;
}): JSX.Element {
  const suite = useEvalSuite(props.name);
  const runs = useEvalRuns(props.name);
  const runList = useRef<HTMLDivElement>(null);
  // The first run the last page appended, else the last row, so focus lands in the table.
  const loadOlder = useLoadOlderRuns(runs, (before) => {
    const links = [...(runList.current?.querySelectorAll<HTMLAnchorElement>('tbody a') ?? [])];
    return links.at(before) ?? links.at(-1) ?? null;
  });
  const { start } = useEvalRunActions(props.name);
  return (
    <>
      <Panel
        titleId="eval-suite-title"
        title={<span className="font-mono">{props.name}</span>}
        flush
        actions={
          suite.data !== undefined && (
            <>
              {props.onEdit !== undefined && (
                <Button variant="secondary" onClick={props.onEdit}>
                  Edit cases
                </Button>
              )}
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
            </>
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
            <ErrorBanner
              error={suite.error}
              {...retryUnlessRefused(suite.error, () => void suite.refetch())}
            />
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
        {!suite.isError && runs.isError && !runs.isFetchNextPageError && (
          <div className={PANEL_PAD}>
            <ErrorBanner
              error={runs.error}
              {...retryUnlessRefused(runs.error, () => void runs.refetch())}
            />
          </div>
        )}
        {!suite.isError &&
          runs.data !== undefined &&
          (runs.data.runs.length === 0 ? (
            <p className={`m-0 border-t border-border text-sm ${PANEL_PAD}`}>
              No runs of this suite yet.
            </p>
          ) : (
            <div ref={runList} className="border-t border-border">
              <Table
                caption="Runs, newest first"
                headers={['Run', 'Version', 'Model', 'State', 'Started']}
                cards
              >
                {runs.data.runs.map((r) => (
                  <tr
                    role="row"
                    key={r.id}
                    className={`${CARD_ROW}${props.run === r.id ? ' bg-subtle' : ''}`}
                  >
                    <td role="cell" data-label="Run" className={`${CARD_CELL} font-mono text-xs`}>
                      <a
                        href={evalsHref(props.name, r.id)}
                        aria-current={props.run === r.id ? 'true' : undefined}
                      >
                        {r.id}
                      </a>
                    </td>
                    <td role="cell" data-label="Version" className={`${CARD_CELL} tabular-nums`}>
                      {r.suite_version}
                    </td>
                    <td role="cell" data-label="Model" className={CARD_CELL}>
                      {runTarget(r, 'default')}
                    </td>
                    <td role="cell" data-label="State" className={CARD_CELL}>
                      <RunState state={r.state} />
                    </td>
                    <td role="cell" data-label="Started" className={CARD_CELL}>
                      <Time value={r.created_at} />
                      {r.scheduled_for !== null && (
                        <span className="text-fg-muted"> by schedule</span>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
              {runs.hasNextPage && (
                <div
                  className={`grid justify-items-start gap-2 border-t border-border ${PANEL_PAD}`}
                >
                  <p className="m-0 text-sm text-fg-muted">
                    Showing the newest {count(runs.data.runs.length)}{' '}
                    {runs.data.runs.length === 1 ? 'run' : 'runs'}.
                  </p>
                  <LoadOlderRuns runs={runs} load={loadOlder} />
                </div>
              )}
            </div>
          ))}
      </Panel>
      {props.run !== undefined && <RunPanel key={props.run} suite={props.name} id={props.run} />}
    </>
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
  const role = useWorkspaceRole();
  const canSave = role !== null && SUITE_WRITERS.has(role);
  // `name` null is a new suite; an open editor for another suite than the URL's is left behind.
  const [editing, setEditing] = useState<{ name: string | null } | null>(null);
  const [saved, setSaved] = useState<{ name: string; version: number } | null>(null);
  // Leaving for another suite drops the note, so coming back can't show a version since replaced.
  // The saved suite itself is spared: a new suite's note is set before the URL moves to it.
  const [shownFor, setShownFor] = useState(suite);
  if (suite !== shownFor) {
    setShownFor(suite);
    if (saved !== null && saved.name !== suite) setSaved(null);
  }
  const editor =
    editing !== null && (editing.name === null || editing.name === suite) ? editing : null;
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
          <SuiteList
            selected={suite}
            onNew={
              canSave
                ? () => {
                    setSaved(null);
                    setEditing({ name: null });
                  }
                : undefined
            }
          />
          {saved !== null && saved.name === suite && editor === null && (
            <p role="status" className="m-0 text-sm">
              Saved version {saved.version}.
            </p>
          )}
          {editor !== null ? (
            <SuiteEditorPanel
              key={editor.name ?? ''}
              name={editor.name}
              onCancel={() => {
                setEditing(null);
              }}
              onSaved={(s) => {
                setEditing(null);
                setSaved({ name: s.name, version: s.version });
                props.onChange({ suite: s.name });
              }}
            />
          ) : (
            suite !== undefined && (
              <SuitePanel
                key={suite}
                name={suite}
                run={run}
                onOpenRun={(id) => {
                  setSaved(null);
                  props.onChange({ suite, run: id });
                }}
                onEdit={
                  canSave
                    ? () => {
                        setSaved(null);
                        setEditing({ name: suite });
                      }
                    : undefined
                }
              />
            )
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
