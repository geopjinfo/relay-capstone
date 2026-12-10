import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { staysInWorkspace } from '../app/query-client.js';
import {
  eraseRun,
  eraseSubject,
  getRetention,
  putRetention,
  type RetentionSettings,
  type SubjectErasureRequest,
} from '../api/retention.js';
import { queryKeys } from './query-keys.js';

// The forms validate drafts with the same schemas the api client parses with.
export { RetentionSettings, SubjectErasureRequest } from '../api/retention.js';

/** The workspace's run retention (REQ-267, REQ-441). */
export function useRetention() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.retention(),
    queryFn: ({ signal }) => getRetention(client, signal),
  });
}

/**
 * Plain calls rather than mutations, so the page keeps its own pending and error state. Erasing
 * drops cached runs and approvals, since a subject batch returns counts only.
 */
export function useRetentionWrites() {
  const { client } = useApi();
  const cache = useQueryClient();
  async function save(setting: RetentionSettings): Promise<void> {
    const stays = staysInWorkspace(cache);
    const saved = await putRetention(client, setting);
    await cache.cancelQueries({ queryKey: queryKeys.retention() });
    if (stays()) cache.setQueryData(queryKeys.retention(), saved);
  }
  function forgetErased(): void {
    for (const queryKey of [queryKeys.runs(), queryKeys.approvals()]) {
      cache.removeQueries({ queryKey, type: 'inactive' });
      // The operator may have navigated to one of these queries while erasure was pending.
      void cache.resetQueries({ queryKey, type: 'active' });
    }
    void Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.allWorkflowStats() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  }
  return {
    save,
    eraseRun: (runId: string) => eraseRun(client, runId),
    eraseSubject: (request: SubjectErasureRequest) => eraseSubject(client, request),
    forgetErased,
  };
}
