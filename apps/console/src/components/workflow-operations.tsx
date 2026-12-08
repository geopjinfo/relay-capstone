import { lazy, Suspense, useRef, useState, type JSX } from 'react';
import { VERBS } from '../copy/copy.js';
import type { DiffChange, VersionSummary, Workflow } from '@relay/contract';
import type { VersionRef } from '../api/endpoints.js';
import {
  useRollbackUndo,
  useVersionAction,
  useVersions,
  useVersionDefinition,
  useWorkflowDiff,
  useWorkflowStats,
  type VersionAction,
} from '../hooks/use-workflow-console.js';
import { formatRate, runsHref } from '../app/workflow-stats.js';
import { AiHealthPanel } from './ai-health-panel.js';
import { Button } from './button.js';
import { SaveAsTemplate } from './save-as-template.js';
import { ConfirmDialog, type ConfirmCopy } from './confirm-dialog.js';
import { Duration } from './duration.js';
import { ErrorBanner } from './error-banner.js';
import { Loading } from './loading.js';
import { SectionBoundary } from './section-boundary.js';
import { RelativeTime } from './relative-time.js';
import { Skeleton } from './skeleton.js';
import { useUndoToast } from './undo-toast.js';
import { TriggerRun } from './trigger-run.js';
import { Time } from './time.js';

const TERM = 'text-fg-muted';
const VALUE = 'm-0 min-w-0 tabular-nums';
const LABEL = 'grid gap-1 label-caps text-fg-muted';
const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';

/** The last 24 hours of one workflow's runs (REQ-250, D-410). A failure is one quiet line. */
function DayStats(props: { workflowId: string }): JSX.Element {
  const { workflowId } = props;
  const stats = useWorkflowStats(workflowId);
  const row = stats.data?.workflows.find((w) => w.workflow_id === workflowId);
  const failed = row?.runs.by_status.failed ?? 0;
  const p50 = row?.duration_ms.p50 ?? null;
  return (
    <section aria-labelledby="workflow-stats-title" className="grid gap-2">
      <h2 id="workflow-stats-title">Last 24 hours</h2>
      {stats.isPending && <Skeleton label="Loading the last 24 hours..." rows={1} />}
      {stats.isError && (
        <p className="m-0 text-sm text-fg-muted">The 24-hour stats couldn&apos;t load.</p>
      )}
      {/* A failed poll hides the numbers it can no longer vouch for, as the list does. */}
      {stats.data !== undefined && !stats.isError && (
        <dl className="m-0 grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          <dt className={TERM}>Runs</dt>
          <dd className={VALUE}>
            <a href={runsHref(workflowId)}>
              {row?.runs.total ?? 0} <span className="visually-hidden">runs in 24 hours</span>
            </a>
          </dd>
          <dt className={TERM}>Failed</dt>
          <dd className={VALUE}>
            {failed === 0 ? (
              '0'
            ) : (
              <a href={runsHref(workflowId, 'failed')}>
                {failed} <span className="visually-hidden">failed runs in 24 hours</span>
              </a>
            )}
          </dd>
          <dt className={TERM}>Success</dt>
          <dd className={VALUE}>{formatRate(row?.success_rate ?? null)}</dd>
          <dt className={TERM}>p50 / p95</dt>
          <dd className={VALUE}>
            {p50 === null ? (
              '–'
            ) : (
              <>
                <Duration ms={p50} /> / <Duration ms={row?.duration_ms.p95 ?? p50} />
              </>
            )}
          </dd>
          <dt className={TERM}>Last run</dt>
          <dd className={VALUE}>
            <RelativeTime
              value={row?.last_run_at ?? null}
              now={stats.dataUpdatedAt}
              empty="none in 24 h"
            />
          </dd>
        </dl>
      )}
    </section>
  );
}

const refText = (ref: VersionRef): string => (ref === 'draft' ? 'draft' : String(ref));
const refLabel = (ref: VersionRef): string =>
  ref === 'draft' ? 'Draft' : `Version ${String(ref)}`;
const parseRef = (text: string): VersionRef => (text === 'draft' ? 'draft' : Number(text));

/**
 * What to compare when nobody has picked: the unpublished draft against what serves, else the
 * newest version against the one before it, else nothing.
 */
export function defaultDiff(
  publishedVersion: number | null,
  draftChanged: boolean,
  versions: readonly VersionSummary[],
): { from: VersionRef; to: VersionRef } | null {
  if (draftChanged && publishedVersion !== null) return { from: publishedVersion, to: 'draft' };
  const [newest, previous] = versions;
  if (newest !== undefined && previous !== undefined)
    return { from: previous.version, to: newest.version };
  return null;
}

/** One change as text: its path by segment, with nodes named by id (REQ-221). */
function ChangeRow(props: { change: DiffChange }): JSX.Element {
  const { change } = props;
  const show = (v: unknown): string => JSON.stringify(v, null, 2);
  return (
    <li className="grid gap-1 rounded-control border border-border p-2">
      <span className="flex flex-wrap items-baseline gap-2">
        <span className="label-caps text-fg-muted">{change.kind}</span>
        <code className="break-all">{change.path.join(' › ') || '(the definition)'}</code>
      </span>
      {change.kind !== 'added' && 'before' in change && (
        <pre className="m-0 text-xs break-words whitespace-pre-wrap">
          <span aria-hidden="true" className="text-fg-muted">
            −{' '}
          </span>
          <span className="visually-hidden">Before: </span>
          {show(change.before)}
        </pre>
      )}
      {change.kind !== 'removed' && 'after' in change && (
        <pre className="m-0 text-xs break-words whitespace-pre-wrap">
          <span aria-hidden="true" className="text-fg-muted">
            +{' '}
          </span>
          <span className="visually-hidden">After: </span>
          {show(change.after)}
        </pre>
      )}
    </li>
  );
}

// The canvas view of a diff (REQ-325) is the builder's canvas, so it loads with that lazy chunk.
const DiffGraph = lazy(async () => {
  const m = await import('../graph/graph-view.js');
  return { default: m.DiffGraph };
});

/** The two definitions a pair names, read only while the canvas view is open. */
function DiffOnCanvas(props: {
  workflow: Workflow;
  from: VersionRef;
  to: VersionRef;
}): JSX.Element {
  const { workflow, from, to } = props;
  const fromVersion = useVersionDefinition(workflow.id, typeof from === 'number' ? from : null);
  const toVersion = useVersionDefinition(workflow.id, typeof to === 'number' ? to : null);
  const fromDef = from === 'draft' ? workflow.definition : fromVersion.data;
  const toDef = to === 'draft' ? workflow.definition : toVersion.data;
  if (fromVersion.isError) return <ErrorBanner error={fromVersion.error} />;
  if (toVersion.isError) return <ErrorBanner error={toVersion.error} />;
  if (fromDef === undefined || toDef === undefined) return <Loading />;
  return (
    <SectionBoundary fallback="The graph couldn't be drawn. The list of changes above has every change.">
      <Suspense fallback={<Loading />}>
        <DiffGraph from={fromDef} to={toDef} fromLabel={refLabel(from)} toLabel={refLabel(to)} />
      </Suspense>
    </SectionBoundary>
  );
}

/** Two pickers and the structural diff between what they name (REQ-221's diff route). */
function Changes(props: {
  workflow: Workflow;
  workflowId: string;
  refs: readonly VersionRef[];
  initial: { from: VersionRef; to: VersionRef } | null;
}): JSX.Element {
  const { workflowId, refs, initial } = props;
  const [picked, setPicked] = useState<{ from: VersionRef; to: VersionRef } | null>(null);
  const [onCanvas, setOnCanvas] = useState(false);
  // A pick that names a ref no longer offered (the draft was published) falls back to the default.
  const valid =
    picked !== null && refs.includes(picked.from) && refs.includes(picked.to) ? picked : null;
  const pair = valid ?? initial;
  const diff = useWorkflowDiff(workflowId, pair?.from ?? null, pair?.to ?? null);
  if (refs.length < 2 || pair === null) {
    return (
      <p className="m-0 text-sm text-fg-muted">
        There is nothing to compare until a second version or a changed draft exists.
      </p>
    );
  }
  const picker = (side: 'from' | 'to', label: string): JSX.Element => (
    <label className={LABEL}>
      {label}
      <select
        className={CONTROL}
        value={refText(pair[side])}
        onChange={(e) => {
          setPicked({ ...pair, [side]: parseRef(e.currentTarget.value) });
        }}
      >
        {refs.map((r) => (
          <option key={refText(r)} value={refText(r)}>
            {refLabel(r)}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-end gap-3">
        {picker('from', 'From')}
        {picker('to', 'To')}
      </div>
      {pair.from === pair.to && (
        <p className="m-0 text-sm text-fg-muted">Pick two different versions to compare.</p>
      )}
      {diff.isFetching && diff.data === undefined && <Loading />}
      {diff.isError && <ErrorBanner error={diff.error} />}
      {pair.from !== pair.to && diff.data !== undefined && (
        <>
          <p role="status" className="m-0 text-sm">
            {diff.data.changes.length === 0
              ? `No changes from ${refLabel(pair.from).toLowerCase()} to ${refLabel(pair.to).toLowerCase()}.`
              : `${String(diff.data.changes.length)} ${diff.data.changes.length === 1 ? 'change' : 'changes'} from ${refLabel(pair.from).toLowerCase()} to ${refLabel(pair.to).toLowerCase()}.`}
          </p>
          {diff.data.changes.length > 0 && (
            <ul aria-label="Changes" className="m-0 grid list-none gap-2 p-0">
              {diff.data.changes.map((c) => (
                <ChangeRow key={`${c.kind}:${c.path.join('\u0000')}`} change={c} />
              ))}
            </ul>
          )}
          {diff.data.changes.length > 0 && (
            <div>
              <Button
                variant="secondary"
                aria-pressed={onCanvas}
                onClick={() => {
                  setOnCanvas((v) => !v);
                }}
              >
                Show on the graph
              </Button>
            </div>
          )}
          {onCanvas && diff.data.changes.length > 0 && (
            <DiffOnCanvas workflow={props.workflow} from={pair.from} to={pair.to} />
          )}
        </>
      )}
    </div>
  );
}

interface Pending {
  action: VersionAction;
  copy: ConfirmCopy;
}

/**
 * The v2 sections of a workflow's page for a signed-in session (REQ-250): its last 24 hours, its
 * version history with publish and rollback, and the diff between any two versions or the draft.
 * Publish and rollback each ask first; on success the page reads the history again and announces
 * what changed, and focus moves to the history's heading. The api checks the caller's role, so a
 * refusal shows as its error here.
 */
export function WorkflowOperations(props: {
  workflow: Workflow;
  /** Two versions to open the Changes section on, as a run's version link asks (REQ-374). */
  compare?: { from: number; to: number } | null;
}): JSX.Element {
  const { workflow } = props;
  const versions = useVersions(workflow.id);
  const action = useVersionAction(workflow.id);
  const [pending, setPending] = useState<Pending | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const first = versions.data?.pages[0];
  // A history whose last read failed may show a draft that's already published, so Publish and
  // Roll back wait until it reads again.
  const stale = versions.isError && !versions.isFetchNextPageError;
  const all = versions.data?.pages.flatMap((p) => p.versions) ?? [];
  const publishedVersion = first?.published_version ?? null;
  const draftChanged = first?.draft_changed ?? false;
  const refs: VersionRef[] = [
    ...(draftChanged ? (['draft'] as const) : []),
    ...all.map((v) => v.version),
  ];

  const askPublish = (): void => {
    // Not disabled while a request is out: focus returns to this button when the confirm closes.
    if (action.isPending) return;
    setPending({
      action: { kind: 'publish' },
      copy: {
        title: `Publish the draft of ${workflow.name}?`,
        description:
          'The draft becomes the newest version, and triggers and hooks run it from now on. ' +
          'Runs already started keep the version they started on.',
        confirm: 'Publish',
      },
    });
  };
  const askRollback = (version: number): void => {
    // Not disabled while a request is out: focus returns to this button when the confirm closes.
    if (action.isPending) return;
    setPending({
      action: { kind: 'rollback', version },
      copy: {
        title: `Roll ${workflow.name} back to version ${String(version)}?`,
        description:
          `Version ${String(version)} is published again as the newest version, and triggers ` +
          'and hooks run it from now on. Runs already started keep their version.' +
          (draftChanged ? ' The unpublished draft is replaced and can’t be recovered here.' : ''),
        confirm: `Roll back to version ${String(version)}`,
        destructive: draftChanged,
      },
    });
  };
  const { rollBackTo, refreshKeys } = useRollbackUndo(workflow.id);
  const undo = useUndoToast(`workflow:${workflow.id}`);
  const confirm = (): void => {
    if (pending === null) return;
    const sent = pending.action;
    const before = publishedVersion;
    setPending(null);
    setOutcome(null);
    undo.withdraw();
    action.mutate(sent, {
      // Focus moves only on success: a refusal leaves it on the button that asked, beside its error.
      onSuccess: () => {
        heading.current?.focus();
        setOutcome(
          sent.kind === 'publish'
            ? 'Published. The draft is now the serving version.'
            : `Rolled back. Version ${String(sent.version)} is published again and now serves.`,
        );
        // The way back is a rollback to what served before (REQ-362); a first publish has none.
        if (before === null) return;
        undo.offer({
          title:
            sent.kind === 'publish'
              ? `Published ${workflow.name}`
              : `${workflow.name} rolled back to version ${String(sent.version)}`,
          description: `Version ${String(before)} served before.`,
          label: sent.kind === 'publish' ? VERBS.rollBack : VERBS.undo,
          undo: () => rollBackTo(before),
          done: `Version ${String(before)} of ${workflow.name} serves again.`,
          refresh: refreshKeys,
        });
      },
    });
  };

  return (
    <>
      <TriggerRun workflow={workflow} />
      <SaveAsTemplate workflow={workflow} />
      <DayStats workflowId={workflow.id} />
      <AiHealthPanel workflow={workflow} />
      <section aria-labelledby="workflow-versions-title" className="grid gap-2">
        <h2 id="workflow-versions-title" ref={heading} tabIndex={-1}>
          Versions
        </h2>
        <p role="status" className="m-0 text-sm">
          {action.isPending ? 'Working...' : outcome}
        </p>
        {action.isError && <ErrorBanner error={action.error} />}
        {versions.isPending && <Skeleton label="Loading versions..." rows={2} />}
        {/* The first read's failure, or a later refetch's (after a publish, say). */}
        {stale && <ErrorBanner error={versions.error} />}
        {first !== undefined && (
          <>
            {draftChanged && (
              <div className="flex flex-wrap items-center gap-3">
                <p className="m-0 text-sm">
                  {publishedVersion === null
                    ? 'Nothing is published yet: the draft is all there is.'
                    : `The draft differs from version ${String(publishedVersion)}, which serves.`}
                </p>
                <Button onClick={askPublish} disabled={stale}>
                  Publish draft
                </Button>
              </div>
            )}
            {all.length === 0 ? (
              <p className="m-0 text-sm text-fg-muted">No version has been published yet.</p>
            ) : (
              <div
                className="table-scroll"
                role="region"
                aria-label="Published versions"
                tabIndex={0}
              >
                <table>
                  <caption className="visually-hidden">Published versions, newest first</caption>
                  <thead>
                    <tr>
                      <th scope="col">Version</th>
                      <th scope="col">Published</th>
                      <th scope="col">Serving</th>
                      <th scope="col">
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {all.map((v) => (
                      <tr key={v.version}>
                        <td className="tabular-nums">{v.version}</td>
                        <td>
                          <Time value={v.created_at} />
                        </td>
                        <td>{v.serving ? 'Serving now' : ''}</td>
                        <td>
                          {!v.serving && (
                            <Button
                              variant="secondary"
                              disabled={stale}
                              onClick={() => {
                                askRollback(v.version);
                              }}
                            >
                              Roll back to version {v.version}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {versions.isFetchNextPageError && <ErrorBanner error={versions.error} />}
            {versions.hasNextPage && (
              <Button
                variant="secondary"
                className="justify-self-start"
                disabled={versions.isFetchingNextPage}
                onClick={() => {
                  void versions.fetchNextPage();
                }}
              >
                {versions.isFetchingNextPage ? 'Loading more...' : 'Load more versions'}
              </Button>
            )}
          </>
        )}
      </section>
      {first !== undefined && (
        <section aria-labelledby="workflow-changes-title" className="grid gap-2">
          <h2 id="workflow-changes-title">Changes</h2>
          <Changes
            workflow={workflow}
            workflowId={workflow.id}
            refs={refs}
            initial={
              props.compare != null &&
              refs.includes(props.compare.from) &&
              refs.includes(props.compare.to)
                ? props.compare
                : defaultDiff(publishedVersion, draftChanged, all)
            }
          />
        </section>
      )}
      <ConfirmDialog
        copy={pending?.copy ?? null}
        onCancel={() => {
          setPending(null);
        }}
        onConfirm={confirm}
      />
    </>
  );
}
