import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { fromThisWorkspace } from '../app/query-client.js';
import { validateWorkflow } from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import { issuesOf, type Issue } from './issues.js';

/** How long the builder waits after the last edit before it asks the server (REQ-323). */
export const CHECK_DELAY_MS = 400;

export type CheckStatus = 'checking' | 'ready' | 'unavailable' | 'failed';

export interface Checks {
  readonly status: CheckStatus;
  /** The last answer's issues; while a newer check runs they stay, a moment behind. */
  readonly issues: readonly Issue[];
  /** The definition `issues` are about: publish trusts them only when it's the one on screen. */
  readonly checked: WorkflowDefinition | null;
  readonly retry: () => void;
}

/**
 * Publish's checks and the lint on the definition being edited, CHECK_DELAY_MS after the last
 * edit. A newer edit drops the request in flight. The route is production-only, so a 404 means
 * the server has no checks to offer, not that the definition is wrong.
 */
export function useValidation(definition: WorkflowDefinition): Checks {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const [due, setDue] = useState(definition);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDue(definition);
    }, CHECK_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [definition]);
  // React Query hashes its key on every render; keyed by the object, that walked the whole
  // definition on each key press (D-1902). The text changes only when a check is due.
  const dueJson = useMemo(() => JSON.stringify(due), [due]);
  const query = useQuery({
    queryKey: queryKeys.validate(dueJson),
    queryFn: ({ signal }) => validateWorkflow(client, due, signal),
    staleTime: Infinity,
    retry: false,
    placeholderData: (previous, query) =>
      fromThisWorkspace(queryClient, query) ? previous : undefined,
  });
  const { data, error, isFetching, isPlaceholderData, refetch } = query;
  const issues = useMemo(() => (data === undefined ? [] : issuesOf(data)), [data]);
  const unavailable = error instanceof ApiError && error.status === 404;
  const status: CheckStatus =
    due !== definition || isFetching
      ? 'checking'
      : query.isError
        ? unavailable
          ? 'unavailable'
          : 'failed'
        : 'ready';
  return {
    status,
    issues: query.isError ? [] : issues,
    checked: data !== undefined && !isPlaceholderData && !query.isError ? due : null,
    retry: () => {
      void refetch();
    },
  };
}
