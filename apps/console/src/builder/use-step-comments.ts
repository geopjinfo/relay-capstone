import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { StepThread, StepThreadList } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { addStepComment, listStepComments, setStepThreadResolved } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import { stepCommentsEnabled, useBootFlags } from '../hooks/use-profile.js';

/** Review threads on one step (REQ-331), and the writes that change them. */
export function useStepComments(workflowId: string, nodeId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const enabled = stepCommentsEnabled(useBootFlags());
  const key = queryKeys.stepComments(workflowId, nodeId);
  const threads = useQuery({
    queryKey: key,
    enabled,
    retry: false,
    queryFn: ({ signal }) => listStepComments(client, workflowId, nodeId, signal),
  });
  // Each write answers the whole thread, so the list updates without a second read. The key
  // comes from the thread, not the step shown now: the selection may have moved since it was sent.
  const put = (thread: StepThread): void => {
    queryClient.setQueryData<StepThreadList>(
      queryKeys.stepComments(workflowId, thread.node_id),
      (old) => {
        if (old === undefined) return old;
        const rest = old.threads.filter((t) => t.id !== thread.id);
        const threads = [...rest, thread].sort((a, b) =>
          a.created_at === b.created_at
            ? a.id.localeCompare(b.id)
            : a.created_at.localeCompare(b.created_at),
        );
        return { threads };
      },
    );
  };
  const add = useMutation({
    mutationFn: (c: { body: string; threadId?: string }) =>
      addStepComment(client, workflowId, {
        node_id: nodeId,
        body: c.body,
        ...(c.threadId === undefined ? {} : { thread_id: c.threadId }),
      }),
    onSuccess: put,
  });
  const resolve = useMutation({
    mutationFn: (c: { threadId: string; resolved: boolean }) =>
      setStepThreadResolved(client, workflowId, c.threadId, c.resolved),
    onSuccess: put,
  });
  return { enabled, threads, add, resolve };
}
