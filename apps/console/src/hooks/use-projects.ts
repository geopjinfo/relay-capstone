import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type {
  FlagsResponse,
  Project,
  ProjectGrant,
  ProjectGrantRole,
  ProjectUpdate,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  createProject,
  deleteProject,
  listProjectGrants,
  listProjects,
  removeProjectGrant,
  setProjectGrant,
  updateProject,
} from '../api/endpoints.js';
import { useBootFlagsQuery } from './use-profile.js';
import { queryKeys } from './query-keys.js';

/** Projects exist only in production with `RELAY_WORKSPACE_PROJECTS` on (REQ-448, REQ-451). */
export function projectsEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_WORKSPACE_PROJECTS' && value)
  );
}

/**
 * The workspace's projects, read only where they exist, so graded sessions make no extra call.
 * `checked` is for a page that already read the flags itself: it reads projects whatever the
 * shell's one-off flags read said, so a failed or early read can't leave it waiting.
 */
export function useProjects(checked?: boolean): {
  /** False until the api's flags are read or fail to read. */
  known: boolean;
  enabled: boolean;
  projects: UseQueryResult<Project[]>;
} {
  const { client } = useApi();
  const flags = useBootFlagsQuery();
  const enabled = checked ?? projectsEnabled(flags.data);
  const projects = useQuery({
    queryKey: queryKeys.projects(),
    queryFn: ({ signal }) => listProjects(client, signal),
    enabled,
  });
  return { known: !flags.isPending, enabled, projects };
}

export type ProjectWrite =
  | { kind: 'created'; project: Project }
  | { kind: 'saved'; project: Project }
  | { kind: 'deleted'; project: Project };

/** Create, rename or move, and delete; `done` runs once the tree, folders and audit reread. */
export function useProjectWrites(done: (write: ProjectWrite) => void) {
  const { client } = useApi();
  const cache = useQueryClient();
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
      done({ kind: 'created', project });
    },
  });
  const update = useMutation({
    mutationFn: ({ id, body }: { id: string; body: ProjectUpdate }) =>
      updateProject(client, id, body),
    onError: reread,
    onSuccess: async (project) => {
      await refresh();
      done({ kind: 'saved', project });
    },
  });
  const remove = useMutation({
    mutationFn: (project: Project) => deleteProject(client, project.id),
    onError: reread,
    onSuccess: async (_data, project) => {
      await refresh();
      done({ kind: 'deleted', project });
    },
  });
  return { create, update, remove };
}

export type GrantWrite =
  { kind: 'capped'; grant: ProjectGrant } | { kind: 'removed'; grant: ProjectGrant };

/** One project's member caps (REQ-451); `done` runs once the caps and audit reread. */
export function useProjectGrants(project: Project, done: (write: GrantWrite) => void) {
  const { client } = useApi();
  const cache = useQueryClient();
  const queryKey = queryKeys.projectGrants(project.id);
  const grants = useQuery({
    queryKey,
    queryFn: ({ signal }) => listProjectGrants(client, project.id, signal),
  });
  // A refusal often means a member's role or the tree changed elsewhere, so reread both.
  const reread = (): Promise<unknown> =>
    Promise.all([
      cache.invalidateQueries({ queryKey }),
      cache.invalidateQueries({ queryKey: queryKeys.members() }),
    ]);
  const settled = async (write: GrantWrite): Promise<void> => {
    await Promise.all([
      cache.invalidateQueries({ queryKey }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
    done(write);
  };
  const save = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: ProjectGrantRole }) =>
      setProjectGrant(client, project.id, userId, role),
    onError: reread,
    onSuccess: (grant) => settled({ kind: 'capped', grant }),
  });
  const remove = useMutation({
    mutationFn: (grant: ProjectGrant) => removeProjectGrant(client, project.id, grant.user_id),
    onError: reread,
    onSuccess: (_data, grant) => settled({ kind: 'removed', grant }),
  });
  return { grants, save, remove };
}
