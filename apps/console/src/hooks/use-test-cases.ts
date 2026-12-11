import { type DefaultError, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TestCase, TestCaseRunResponse } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { deleteTestCase, listTestCases, putTestCase, runTestCases } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/** What a run was checked against: the workflow's `updated_at` and each case's revision then. */
export interface TestRunBasis {
  workflowAt: string | undefined;
  revisions: ReadonlyMap<string, number>;
}

/**
 * A workflow's saved test cases and the calls the Tests page makes (REQ-337). `workflowId` is
 * null outside the production profile, which has no such routes, so nothing is asked there.
 */
export function useTestCases(workflowId: string | null) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const id = workflowId ?? '';
  const key = queryKeys.testCases(id);
  const list = useQuery({
    queryKey: key,
    enabled: workflowId !== null,
    queryFn: async ({ signal }) => (await listTestCases(client, id, signal)).test_cases,
  });
  // The basis rides as the variables so the page can tell when a result has gone stale.
  const run = useMutation<TestCaseRunResponse, DefaultError, TestRunBasis>({
    mutationFn: () => runTestCases(client, id),
  });
  return {
    list,
    run,
    key,
    // A plain call, not a shared mutation: a second delete must not drop the first one's Undo.
    remove: async (name: string): Promise<void> => {
      try {
        await deleteTestCase(client, id, name);
      } finally {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    /** Puts a deleted case back as it was: create only, so a newer one of that name stays. */
    restore: (saved: TestCase) =>
      putTestCase(client, id, saved.name, { case: saved.case, revision: 0 }),
  };
}
