import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { listSecretBindings, putSecretBindings } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/** A workflow's per-tenant secret bindings (REQ-384): the list and a whole-map save per tenant. */
export function useSecretBindings(workflowId: string) {
  const { client } = useApi();
  const cache = useQueryClient();
  const queryKey = queryKeys.secretBindings(workflowId);
  const bindings = useQuery({
    queryKey,
    queryFn: ({ signal }) => listSecretBindings(client, workflowId, signal),
    retry: false,
  });
  const save = useMutation({
    mutationFn: (input: { tenant: string; bindings: Record<string, string> }) =>
      putSecretBindings(client, workflowId, input.tenant, { bindings: input.bindings }),
    // The PUT answers every tenant's map, so the list needs no second read.
    onSuccess: async (tenants) => {
      cache.setQueryData(queryKey, tenants);
      await cache.invalidateQueries({ queryKey: queryKeys.audit() });
    },
  });
  return { bindings, save };
}
