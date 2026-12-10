import { useState, type JSX } from 'react';
import type { Project, WorkflowStatsRow } from '@relay/contract';
import { childrenOf, projectPath } from '../app/project-tree.js';
import { hrefFor } from '../app/router.js';
import { stringifySearch } from '../app/search.js';
import { formatRate, runsHref } from '../app/workflow-stats.js';
import { Button, buttonClass } from '../components/button.js';
import { Duration } from '../components/duration.js';
import { ConceptHelp } from '../components/concept-help.js';
import { TeachingEmptyState } from '../components/teaching-empty-state.js';
import { EMPTY_STATES } from '../copy/copy.js';
import { ErrorBanner } from '../components/error-banner.js';
import { RelativeTime } from '../components/relative-time.js';
import { StatusChip } from '../components/status-chip.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { ExamplesActions } from '../components/examples-actions.js';
import { useExamples } from '../hooks/use-examples.js';
import { examplesEnabled, nlCompilerEnabled, useBootFlags } from '../hooks/use-profile.js';
import { useProjects } from '../hooks/use-projects.js';
import { useWorkflowPages, useWorkflowStats } from '../hooks/use-workflow-console.js';
import { ContextualHint } from '../components/contextual-hint.js';
import { PageHeader } from '../components/page-header.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { ICON, LayoutTemplate, Plus, Workflow } from '../components/icons.js';
import { TableSkeleton } from '../components/table-skeleton.js';
import { useRowEntrance } from '../motion/use-row-entrance.js';

// Under 768 px each row is a card: cells stack, each led by its column name (as the runs list).
const CELL =
  'max-md:flex max-md:gap-2 max-md:border-0 max-md:py-0.5 max-md:before:w-28 ' +
  'max-md:before:shrink-0 max-md:before:text-fg-muted max-md:before:content-[attr(data-label)]';

const WORKFLOW_COLUMNS = [
  'Workflow',
  'Status',
  'Trigger',
  'Runs, 24 h',
  'Success',
  'p50',
  'Last run',
];

/** The 24-hour cells; unknown while the stats load or after they fail, which a line explains. */
function StatCells(props: {
  workflowId: string;
  row: WorkflowStatsRow | undefined;
  known: boolean;
  now: number;
}): JSX.Element {
  const { workflowId, row, known, now } = props;
  if (!known) {
    return (
      <>
        {['Runs, 24 h', 'Success', 'p50', 'Last run'].map((label) => (
          <td key={label} data-label={label} className={CELL}>
            <span aria-hidden="true">–</span>
            <span className="visually-hidden">unknown</span>
          </td>
        ))}
      </>
    );
  }
  const failed = row?.runs.by_status.failed ?? 0;
  const p50 = row?.duration_ms.p50 ?? null;
  return (
    <>
      <td role="cell" data-label="Runs, 24 h" className={`${CELL} tabular-nums`}>
        <span className="flex flex-wrap items-baseline gap-x-2">
          <a href={runsHref(workflowId)}>
            {row?.runs.total ?? 0}{' '}
            <span className="visually-hidden">runs of {workflowId} in 24 hours</span>
          </a>
          {failed > 0 && (
            <a href={runsHref(workflowId, 'failed')} className="text-xs text-danger-text">
              {failed} failed <span className="visually-hidden">runs of {workflowId}</span>
            </a>
          )}
        </span>
      </td>
      <td role="cell" data-label="Success" className={`${CELL} tabular-nums`}>
        {formatRate(row?.success_rate ?? null)}
      </td>
      <td role="cell" data-label="p50" className={CELL}>
        {p50 === null ? '–' : <Duration ms={p50} />}
      </td>
      <td role="cell" data-label="Last run" className={CELL}>
        <RelativeTime value={row?.last_run_at ?? null} now={now} empty="none in 24 h" />
      </td>
    </>
  );
}

/** "7 workflows · 5 published", as the preview's eyebrow; "+" while more pages remain. */
function countLine(workflows: readonly { status: string }[], more: boolean): string {
  const plus = more ? '+' : '';
  const published = workflows.filter((w) => w.status === 'published').length;
  return `${String(workflows.length)}${plus} workflow${workflows.length === 1 && !more ? '' : 's'} · ${String(published)}${plus} published`;
}

const folderHref = (project: string | undefined, nested = false): string =>
  `#/workflows${stringifySearch({ project, nested: nested ? '1' : undefined })}`;

/**
 * Where the list is in the project tree (REQ-451): a breadcrumb back to every workflow, the
 * projects inside this one as folders, and a switch to count their workflows too.
 */
function ProjectFolders(props: {
  projects: readonly Project[];
  current: Project | undefined;
  nested: boolean;
}): JSX.Element {
  const { projects, current, nested } = props;
  const inside = childrenOf(projects).get(current?.id ?? null) ?? [];
  const path = current === undefined ? [] : projectPath(projects, current.id);
  return (
    <div className="grid gap-2">
      <nav aria-label="Project path">
        <ol className="m-0 flex list-none flex-wrap gap-x-2 p-0 text-sm @5xl:font-medium">
          <li>
            {current === undefined ? (
              <span aria-current="page">All workflows</span>
            ) : (
              <a href={folderHref(undefined)}>All workflows</a>
            )}
          </li>
          {path.map((project) => (
            <li
              key={project.id}
              className="before:pe-2 before:text-fg-muted before:content-['/'_/_'']"
            >
              {project.id === current?.id ? (
                <span aria-current="page">{project.name}</span>
              ) : (
                <a href={folderHref(project.id, nested)}>{project.name}</a>
              )}
            </li>
          ))}
        </ol>
      </nav>
      {inside.length > 0 && (
        <ul
          aria-label="Projects here"
          className="m-0 flex list-none flex-wrap gap-2 p-0 @5xl:flex-col @5xl:gap-1"
        >
          {inside.map((project) => (
            <li key={project.id}>
              <a
                href={folderHref(project.id, nested)}
                className="inline-flex min-h-8 items-center rounded-control border border-border bg-surface px-2 no-underline @5xl:flex @5xl:border-transparent @5xl:bg-transparent @5xl:hover:bg-subtle"
              >
                {project.name}
              </a>
            </li>
          ))}
        </ul>
      )}
      {current !== undefined && (
        <a href={folderHref(current.id, !nested)} className="justify-self-start text-sm">
          {nested ? 'Show only this project’s workflows' : 'Include nested projects'}
        </a>
      )}
    </div>
  );
}

/**
 * The workflows list for a signed-in session (REQ-250): every workflow, newest first in pages of
 * 50, with its last 24 hours of runs from `GET /stats/workflows` (D-410), refreshed every 30 s.
 * Counts link to the runs list filtered the same way. A stats failure leaves the list usable and
 * says so. Where projects are on (REQ-451), the list can open one project, alone or with its
 * nested projects, and shows the projects inside it as folders.
 */
export function WorkflowsExplorer(props: {
  project?: string | undefined;
  nested: boolean;
}): JSX.Element {
  const { known: flagsRead, enabled, projects } = useProjects();
  const boot = useBootFlags();
  const describing = nlCompilerEnabled(boot);
  const examplesOn = examplesEnabled(boot);
  const examples = useExamples(examplesOn);
  const exampleIds = new Set((examples.data?.examples ?? []).map((e) => e.workflow_id));
  const role = useWorkspaceRole();
  // Loading needs workflows:write and removing workflows:publish, both editor and up.
  const managesExamples = examplesOn && (role === 'editor' || role === 'admin' || role === 'owner');
  // Without projects the address's project is ignored, so the list stays the whole workspace.
  const folder = enabled && props.project !== undefined ? props.project : undefined;
  const current = projects.data?.find((p) => p.id === folder);
  // A deleted or mistyped project would read as an empty workspace, so it says so instead.
  const missing = folder !== undefined && projects.data !== undefined && current === undefined;
  // An address naming a project waits for the flags and the tree, so it never shows every
  // workflow first or asks for a project that isn't there.
  const list = useWorkflowPages(
    folder === undefined ? undefined : { projectId: folder, nested: props.nested },
    props.project === undefined || (flagsRead && (folder === undefined || current !== undefined)),
  );
  const stats = useWorkflowStats(null);
  // A name or id filter over the loaded rows (AUDIT workflows list, D-2274); the count says how
  // many match and that more may sit behind Load more.
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const shown =
    needle === ''
      ? list.workflows
      : list.workflows.filter(
          (w) => w.name.toLowerCase().includes(needle) || w.id.toLowerCase().includes(needle),
        );
  const entering = useRowEntrance(missing ? [] : shown.map((w) => w.id));
  const byId = new Map((stats.data?.workflows ?? []).map((w) => [w.workflow_id, w]));
  // After a failed poll the old numbers stay cached, but the page no longer vouches for them.
  const known = stats.data !== undefined && !stats.isError;
  return (
    <section aria-labelledby="workflows-title" className="@container grid gap-3">
      <PageHeader
        titleId="workflows-title"
        title="Workflows"
        eyebrow={
          current !== undefined
            ? `Project · ${current.name}`
            : list.isSuccess
              ? countLine(list.workflows, list.hasMore)
              : 'All projects'
        }
        help={<ConceptHelp term="Workflow" />}
        actions={
          <>
            {describing && <a href={hrefFor({ name: 'describe' })}>Start from plain English</a>}
            <a href={hrefFor({ name: 'templates' })} className={buttonClass('secondary')}>
              <LayoutTemplate {...ICON} />
              From a template
            </a>
            <a href={hrefFor({ name: 'new_workflow' })} className={buttonClass('primary')}>
              <Plus {...ICON} />
              New workflow
            </a>
          </>
        }
      />
      <ContextualHint
        screen="workflows"
        heading={() => document.getElementById('workflows-title')}
      />
      {managesExamples && <ExamplesActions examples={examples.data?.examples ?? []} />}
      {projects.isError && (
        <ErrorBanner error={projects.error} onRetry={() => void projects.refetch()} />
      )}
      {missing && (
        <p>
          This project isn’t in this workspace. It may have been deleted.{' '}
          <a href={folderHref(undefined)}>Show all workflows</a>.
        </p>
      )}
      {/* From 64rem of page the projects stand in a column beside the list, as the preview's tree. */}
      <div
        className={`grid gap-4 ${
          !missing && projects.data !== undefined
            ? '@5xl:grid-cols-[13rem_minmax(0,1fr)] @5xl:items-start @5xl:gap-6'
            : ''
        }`}
      >
        {!missing && projects.data !== undefined && (
          <aside aria-label="Projects" className="grid content-start gap-2">
            <p className="m-0 label-caps text-fg-muted max-@5xl:sr-only">Projects</p>
            <ProjectFolders projects={projects.data} current={current} nested={props.nested} />
          </aside>
        )}
        <div className="grid min-w-0 content-start gap-3">
          {list.isPending && !missing && !projects.isError && (
            <TableSkeleton columns={WORKFLOW_COLUMNS} />
          )}
          {list.error !== null && <ErrorBanner error={list.error} />}
          {list.isSuccess &&
            list.workflows.length === 0 &&
            (folder === undefined ? (
              <TeachingEmptyState copy={EMPTY_STATES.workflows} />
            ) : (
              <p>
                {props.nested
                  ? 'No workflows in this project or its nested projects.'
                  : 'No workflows in this project.'}
              </p>
            ))}
          {!missing && list.workflows.length > 0 ? (
            <Panel
              titleId="workflow-list-title"
              title="Matching workflows"
              flush
              actions={
                <span className="font-mono text-xs text-fg-muted tabular-nums">
                  {`${String(shown.length)}${list.hasMore && needle === '' ? '+' : ''} shown`}
                </span>
              }
            >
              <div
                className={`flex flex-wrap items-end gap-x-3 gap-y-1 border-b border-border ${PANEL_PAD}`}
              >
                <label className="grid gap-1 label-caps text-fg-muted">
                  Filter by name or id
                  <input
                    type="search"
                    value={q}
                    className="min-h-8 w-64 max-w-full rounded-control border border-border-strong bg-surface px-2 font-sans text-sm tracking-normal text-fg normal-case"
                    onChange={(e) => {
                      setQ(e.currentTarget.value);
                    }}
                  />
                </label>
                {/* Mounted with the field, so each new count is announced as it changes. */}
                <p
                  role="status"
                  data-match-count=""
                  className="m-0 min-h-8 content-center text-sm text-fg-muted"
                >
                  {needle === ''
                    ? ''
                    : `${String(shown.length)} of ${String(list.workflows.length)} ${
                        list.hasMore ? 'loaded ' : ''
                      }workflow${list.workflows.length === 1 ? '' : 's'} match.${
                        list.hasMore ? ' Load more to search the rest.' : ''
                      }`}
                </p>
              </div>
              {/* Mounted from the start, so a screen reader announces the text when it appears. */}
              <p role="status" className={`m-0 text-sm text-fg-muted empty:hidden ${PANEL_PAD}`}>
                {stats.isError
                  ? 'The 24-hour stats couldn’t load, so those columns are blank. The list still works.'
                  : null}
              </p>
              {shown.length === 0 && (
                <p className={`m-0 flex flex-wrap items-center gap-2 ${PANEL_PAD}`}>
                  No workflow{list.hasMore ? ' loaded so far' : ''} matches “{q.trim()}”.
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setQ('');
                    }}
                  >
                    Clear the filter
                  </Button>
                </p>
              )}
              {shown.length > 0 && (
                <table role="table" className="w-full max-md:block max-md:p-2">
                  <caption className="visually-hidden">
                    Workflows, newest first, with runs created in the last 24 hours
                  </caption>
                  <thead role="rowgroup" className="max-md:sr-only">
                    <tr role="row">
                      <th role="columnheader" scope="col">
                        Workflow
                      </th>
                      <th role="columnheader" scope="col">
                        Status
                      </th>
                      <th role="columnheader" scope="col">
                        Trigger
                      </th>
                      <th role="columnheader" scope="col">
                        Runs, 24 h
                      </th>
                      <th role="columnheader" scope="col">
                        Success
                      </th>
                      <th role="columnheader" scope="col">
                        p50
                      </th>
                      <th role="columnheader" scope="col">
                        Last run
                      </th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup" className="max-md:grid max-md:gap-2">
                    {shown.map((w) => (
                      <tr
                        role="row"
                        key={w.id}
                        className={`max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2 ${entering.has(w.id) ? 'row-enter' : ''}`}
                      >
                        <td role="cell" data-label="Workflow" className={CELL}>
                          <span className="flex items-center gap-2.5">
                            <span
                              aria-hidden="true"
                              className="inline-grid size-7 shrink-0 place-items-center rounded-control bg-subtle text-fg-muted max-md:hidden"
                            >
                              <Workflow {...ICON} />
                            </span>
                            <span className="grid min-w-0">
                              <span className="flex flex-wrap items-baseline gap-2">
                                <a
                                  href={hrefFor({ name: 'workflow', workflowId: w.id })}
                                  className="font-medium"
                                >
                                  {w.name}
                                </a>
                                {exampleIds.has(w.id) && (
                                  <span className="rounded-control border border-border px-1 text-xs text-fg-muted">
                                    Example
                                  </span>
                                )}
                              </span>
                              <span className="font-mono text-xs text-fg-muted">{w.id}</span>
                            </span>
                          </span>
                        </td>
                        <td role="cell" data-label="Status" className={CELL}>
                          <StatusChip status={w.status} labelled />
                        </td>
                        <td role="cell" data-label="Trigger" className={CELL}>
                          {w.trigger_type}
                        </td>
                        <StatCells
                          workflowId={w.id}
                          row={byId.get(w.id)}
                          known={known}
                          now={stats.dataUpdatedAt}
                        />
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {(list.loadMoreError !== null || list.hasMore) && (
                <div className={`grid gap-3 border-t border-border ${PANEL_PAD}`}>
                  {list.loadMoreError !== null && <ErrorBanner error={list.loadMoreError} />}
                  {list.hasMore && (
                    <Button
                      variant="secondary"
                      className="justify-self-start"
                      onClick={list.loadMore}
                      disabled={list.loadingMore}
                    >
                      {list.loadingMore ? 'Loading more...' : 'Load more'}
                    </Button>
                  )}
                </div>
              )}
            </Panel>
          ) : (
            // Stats failures still get said before the list has rows.
            <p role="status" className="m-0 text-sm text-fg-muted empty:hidden">
              {stats.isError
                ? 'The 24-hour stats couldn’t load, so those columns are blank. The list still works.'
                : null}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
