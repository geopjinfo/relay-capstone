import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiKey, CreateApiKeyRequest } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { createApiKey, listApiKeys, revokeApiKey } from '../api/endpoints.js';
import { API_KEY_CREATION } from '../app/settings.js';
import { queryKeys } from './query-keys.js';

/**
 * API keys (REQ-212, REQ-437). `visit` is read when a create starts and `issued` gets the one-time key
 * with that visit, so the page shows it only to the visit that asked; the key never enters the
 * query cache.
 */
export function useApiKeys<Visit>(
  visit: () => Visit,
  issued: (key: string, startedDuring: Visit) => void,
) {
  const { client } = useApi();
  const cache = useQueryClient();
  const queryKey = queryKeys.apiKeys();
  const keys = useQuery({ queryKey, queryFn: ({ signal }) => listApiKeys(client, signal) });
  const refresh = () => {
    void cache.invalidateQueries({ queryKey });
    void cache.invalidateQueries({ queryKey: queryKeys.audit() });
  };
  const create = useMutation({
    ...API_KEY_CREATION,
    mutationFn: async (body: CreateApiKeyRequest) => {
      const startedDuring = visit();
      const created = await createApiKey(client, body);
      issued(created.key, startedDuring);
    },
    onSuccess: refresh,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => revokeApiKey(client, id),
    onSuccess: (updated) => {
      cache.setQueryData(queryKey, (current: ApiKey[] | undefined) =>
        current === undefined
          ? undefined
          : current.map((key) => (key.id === updated.id ? updated : key)),
      );
      refresh();
    },
  });
  return { keys, create, revoke };
}
