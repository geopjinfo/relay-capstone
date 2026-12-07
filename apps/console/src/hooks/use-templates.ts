import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useCallback } from 'react';
import type {
  SimulationEvent,
  TemplateDetail,
  TemplateInstantiateRequest,
  TemplateList,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  getTemplate,
  instantiateTemplate,
  listTemplates,
  simulateTemplate,
} from '../api/templates.js';
import { queryKeys } from './query-keys.js';

export { thumbnailUrl } from '../api/templates.js';

/** Templates change only with a deploy, so one read serves the session (REQ-342). */
export function useTemplates(): UseQueryResult<TemplateList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.templates(),
    queryFn: ({ signal }) => listTemplates(client, signal),
    staleTime: Infinity,
  });
}

export function useTemplate(id: string): UseQueryResult<TemplateDetail> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.template(id),
    queryFn: ({ signal }) => getTemplate(client, id, signal),
    staleTime: Infinity,
  });
}

/** "Try it": a template's sample on the simulator. Stores nothing, so it isn't cached. */
export function useTryTemplate(): (
  id: string,
  sample: string,
  signal: AbortSignal,
) => Promise<SimulationEvent[]> {
  const { client } = useApi();
  return useCallback(
    (id, sample, signal) => simulateTemplate(client, id, sample, signal),
    [client],
  );
}

/**
 * "Use this template" (REQ-343). The one-time webhook secret comes back in the mutation's data
 * only, never the query cache, so it leaves with the page.
 */
export function useInstantiateTemplate(id: string) {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (body: TemplateInstantiateRequest) => instantiateTemplate(client, id, body),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: queryKeys.workflows() });
    },
  });
}
