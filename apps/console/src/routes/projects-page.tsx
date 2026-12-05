import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project, ProjectUpdate } from '@relay/contract';
import { useEffect, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { useApi } from '../api/api-context.js';
import { createProject, deleteProject, updateProject } from '../api/endpoints.js';
import { childrenOf, parentChoices } from '../app/project-tree.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { queryKeys } from '../hooks/query-keys.js';
import { useProjects } from '../hooks/use-projects.js';
import { ProjectAccess } from './project-access.js';

const CONTROL = 'min-h-8 rounded-control border border-border-strong bg-surface px-2';
const ROOT = '';

/** Indents an option by its level, since a select can't nest. */
function ParentField(props: {
  label?: string;
  projects: readonly Project[];
  moving: Project | null;
  value: string;
}): JSX.Element {
  const { label, projects, moving, value } = props;
  return (
    <select
      name="parent"
      {...(label === undefined ? {} : { 'aria-label': label })}
      defaultValue={value}
      className={CONTROL}
    >
      <option value={ROOT}>Top level</option>
      {parentChoices(projects, moving?.id ?? null).map(({ project, level }) => (
        <option key={project.id} value={project.id}>
          {`${' '.repeat(level - 1)}${project.name}`}
        </option>
      ))}
    </select>
  );
}

function fieldText(fields: FormData, name: string): string {
  const value = fields.get(name);
  return typeof value === 'string' ? value : '';
}

/** Only what changed, so a plain rename never sends a move (and writes no move audit row). */
export function projectChange(project: Project, name: string, parent: string): ProjectUpdate {
  const change: ProjectUpdate = {};
  const trimmed = name.trim();
  if (trimmed !== '' && trimmed !== project.name) change.name = trimmed;
  const parentId = parent === ROOT ? null : parent;
  if (parentId !== project.parent_id) change.parent_id = parentId;
  return change;
}

/** One level of the tree as a list, each project's own projects nested inside its item. */
function ProjectBranch(props: {
  label?: string;
  parent: string | null;
  tree: ReadonlyMap<string | null, readonly Project[]>;
  render: (project: Project) => JSX.Element;
}): JSX.Element | null {
  const { label, parent, tree, render } = props;
  const projects = tree.get(parent) ?? [];
  if (projects.length === 0) return null;
  return (
    <ul
      aria-label={label}
      className={`m-0 grid list-none gap-2 p-0 ${parent === null ? '' : 'mt-2 ms-6'}`}
    >
      {projects.map((project) => (
        <li key={project.id} className="rounded-control border border-border bg-surface p-2">
          {render(project)}
          <ProjectBranch parent={project.id} tree={tree} render={render} />
        </li>
      ))}
    </ul>
  );
}

/**
 * Settings > Projects (REQ-451): the workspace's projects as a tree, five levels at most. Admins
 * and owners create, rename, move and delete, and cap members per project; everyone else reads.
 * The api checks every write.
 */
export function ProjectsPage({ writable }: { writable: boolean }): JSX.Element {
  const { client } = useApi();
  const cache = useQueryClient();
  // Admin only mounts this page after its own flags read showed projects on.
  const { projects } = useProjects(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Project | null>(null);
  const status = useRef<HTMLParagraphElement>(null);

  // A save remounts the form and a delete removes it, so focus moves to the outcome instead.
  useEffect(() => {
    if (notice !== null) status.current?.focus();
  }, [notice]);

  const refresh = (): Promise<unknown> =>
    Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.projects() }),
      cache.invalidateQueries({ queryKey: queryKeys.workflowPages() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  // A refusal often means someone else changed the tree, so read it again either way.
  const reread = (): Promise<unknown> =>
    cache.invalidateQueries({ queryKey: queryKeys.projects() });
  const create = useMutation({
    mutationFn: (body: { name: string; parent_id?: string }) => createProject(client, body),
    onError: reread,
    onSuccess: async (project) => {
      await refresh();
      setNotice(`Created ${project.name}.`);
    },
  });
  const update = useMutation({
    mutationFn: ({ id, body }: { id: string; body: ProjectUpdate }) =>
      updateProject(client, id, body),
    onError: reread,
    onSuccess: async (project) => {
      await refresh();
      setNotice(`Saved ${project.name}.`);
    },
  });
  const remove = useMutation({
    mutationFn: (project: Project) => deleteProject(client, project.id),
    onError: reread,
    onSuccess: async (_data, project) => {
      await refresh();
      setNotice(`Deleted ${project.name}.`);
    },
  });

  function start(): void {
    setNotice(null);
    create.reset();
    update.reset();
    remove.reset();
  }

  function submitCreate(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const name = fieldText(fields, 'name').trim();
    const parent = fieldText(fields, 'parent');
    start();
    if (name === '') {
      setNotice('Give the project a name.');
      return;
    }
    create.mutate(parent === ROOT ? { name } : { name, parent_id: parent }, {
      onSuccess: () => {
        form.reset();
      },
    });
  }

  function submitUpdate(event: SubmitEvent<HTMLFormElement>, project: Project): void {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const body = projectChange(project, fieldText(fields, 'name'), fieldText(fields, 'parent'));
    start();
    if (Object.keys(body).length === 0) {
      setNotice(`No changes to ${project.name}.`);
      return;
    }
    update.mutate({ id: project.id, body });
  }

  if (projects.isPending) return <Loading />;
  if (projects.data === undefined)
    return <ErrorBanner error={projects.error} onRetry={() => void projects.refetch()} />;

  const all = projects.data;
  const tree = childrenOf(all);
  const pending = create.isPending || update.isPending || remove.isPending;
  const error = create.error ?? update.error ?? remove.error;

  function renderProject(project: Project): JSX.Element {
    if (!writable)
      return (
        <span>
          {project.name}
          {project.is_default && <span className="text-fg-muted"> (default)</span>}
        </span>
      );
    return (
      <>
        <form
          // A new key after a save resets the fields to what the api now holds.
          key={`${project.name}:${project.parent_id ?? ''}`}
          aria-label={project.name}
          onSubmit={(event) => {
            submitUpdate(event, project);
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <input
            name="name"
            aria-label={`Name of ${project.name}`}
            defaultValue={project.name}
            required
            maxLength={120}
            className={CONTROL}
          />
          {project.is_default ? (
            <span className="text-sm text-fg-muted">Default project, stays at the top level</span>
          ) : (
            <ParentField
              label={`Parent of ${project.name}`}
              projects={all}
              moving={project}
              value={project.parent_id ?? ROOT}
            />
          )}
          <Button type="submit" variant="secondary" disabled={pending}>
            Save
          </Button>
          {!project.is_default && (
            <Button
              variant="secondary"
              disabled={pending}
              onClick={() => {
                setConfirm(project);
              }}
            >
              Delete
            </Button>
          )}
        </form>
        <ProjectAccess project={project} onNotice={setNotice} />
      </>
    );
  }

  return (
    <>
      <p className="m-0 text-fg-muted">
        Projects hold workflows like folders and nest up to five levels deep.
      </p>
      {notice !== null && (
        <p role="status" ref={status} tabIndex={-1}>
          {notice}
        </p>
      )}
      {error !== null && <ErrorBanner error={error} />}
      <ProjectBranch label="Projects" parent={null} tree={tree} render={renderProject} />
      {writable && (
        <form
          onSubmit={submitCreate}
          className="grid justify-items-start gap-2 rounded-control border border-border bg-surface p-3"
        >
          <h2 className="m-0">New project</h2>
          <label className="grid gap-1">
            Project name
            <input name="name" required maxLength={120} className={CONTROL} />
          </label>
          <label className="grid gap-1">
            Inside
            <ParentField projects={all} moving={null} value={ROOT} />
          </label>
          <Button type="submit" disabled={pending}>
            Create project
          </Button>
        </form>
      )}
      <ConfirmDialog
        copy={
          confirm === null
            ? null
            : {
                title: 'Delete project?',
                description: `Delete ${confirm.name}. A project that still holds workflows or projects can't be deleted; move them out first.`,
                confirm: 'Delete project',
                destructive: true,
              }
        }
        onCancel={() => {
          setConfirm(null);
        }}
        onConfirm={() => {
          if (confirm === null) return;
          start();
          remove.mutate(confirm);
          setConfirm(null);
        }}
      />
    </>
  );
}
