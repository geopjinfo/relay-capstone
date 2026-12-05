import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { FlagsResponse, Project } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { listProjects } from '../api/endpoints.js';
import { useBootFlagsQuery } from './use-profile.js';
import { queryKeys } from './query-keys.js';

/** Projects exist only in production with `RELAY_WORKSPACE_PROJECTS` on (REQ-448, REQ-451). */
export function projectsEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_WORKSPACE_PROJECTS' && value)
  );
}

/** The workspace's projects, read only where they exist, so graded sessions make no extra call. */
/**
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
