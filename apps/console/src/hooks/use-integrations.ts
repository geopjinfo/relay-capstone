import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { Integration, IntegrationDiff, IntegrationList } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getIntegration, getIntegrationDiff, listIntegrations } from '../api/integrations.js';
import { queryKeys } from './query-keys.js';

export function useIntegrations(enabled = true): UseQueryResult<IntegrationList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integrations(),
    queryFn: ({ signal }) => listIntegrations(client, signal),
    enabled,
  });
}

export function useIntegration(name: string): UseQueryResult<Integration> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.integration(name),
    queryFn: ({ signal }) => getIntegration(client, name, signal),
  });
}

/**
 * A diff of two stored versions (REQ-495). Versions never change once stored, but the workflows
 * pinned to them do, so it is read again on each visit rather than kept for the session.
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
