import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { Integration, IntegrationDiff, IntegrationList } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getIntegration, getIntegrationDiff, listIntegrations } from '../api/integrations.js';
import { queryKeys } from './query-keys.js';

/** `enabled` holds a read until it's needed; `staleTime` lets a picker reuse one for a while. */
export interface IntegrationReadOptions {
  readonly enabled?: boolean;
  readonly staleTime?: number;
}

export function useIntegrations(
  options: IntegrationReadOptions = {},
): UseQueryResult<IntegrationList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integrations(),
    queryFn: ({ signal }) => listIntegrations(client, signal),
    enabled: options.enabled ?? true,
    staleTime: options.staleTime ?? 0,
  });
}

export function useIntegration(
  name: string,
  options: IntegrationReadOptions = {},
): UseQueryResult<Integration> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integration(name),
    queryFn: ({ signal }) => getIntegration(client, name, signal),
    enabled: (options.enabled ?? true) && name !== '',
    staleTime: options.staleTime ?? 0,
  });
}

/**
 * A diff of two stored versions (REQ-495). Versions never change once stored, but the workflows
 * pinned to them do, so it is refetched on each visit (the default `staleTime: 0`), not kept
 * for the session.
 */
export function useIntegrationDiff(
  name: string,
  from: number | null,
  to: number | null,
  enabled = true,
): UseQueryResult<IntegrationDiff> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integrationDiff(name, from, to),
    queryFn: ({ signal }) => getIntegrationDiff(client, name, { from, to }, signal),
    enabled,
  });
}
