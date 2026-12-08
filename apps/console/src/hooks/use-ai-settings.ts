import type { AiBudgetKeyQuery, AiBudgetUpdate } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import {
  deleteAiBudget,
  getAiBudgets,
  listProviderConnections,
  putAiBudget,
  registerProviderConnection,
  setProviderConnectionEnabled,
  testProviderConnection,
  type ProviderConnection,
  type ProviderConnectionInput,
} from '../api/ai-settings.js';
import { queryKeys } from './query-keys.js';

export type { ProviderConnection } from '../api/ai-settings.js';

/**
 * Provider connections (REQ-411, REQ-438). `register` is a plain call, not a mutation, so the
 * API key never sits in mutation variables or devtools, as secrets do (REQ-437).
 */
export function useProviderConnections() {
  const { client } = useApi();
  const cache = useQueryClient();
  const connections = useQuery({
    queryKey: queryKeys.aiConnections(),
    queryFn: ({ signal }) => listProviderConnections(client, signal),
  });
  const register = async (input: ProviderConnectionInput): Promise<ProviderConnection> => {
    const made = await registerProviderConnection(client, input);
    await cache.invalidateQueries({ queryKey: queryKeys.aiConnections() });
    return made;
  };
  return { connections, register };
}

export function useConnectionActions(id: string) {
  const { client } = useApi();
  const cache = useQueryClient();
  const test = useMutation({ mutationFn: () => testProviderConnection(client, id) });
  const setEnabled = useMutation({
    mutationFn: (enabled: boolean) => setProviderConnectionEnabled(client, id, enabled),
    onSuccess: (updated) => {
      cache.setQueryData<ProviderConnection[]>(queryKeys.aiConnections(), (list) =>
        list?.map((connection) => (connection.id === updated.id ? updated : connection)),
      );
      void cache.invalidateQueries({ queryKey: queryKeys.aiConnections() });
    },
  });
  return { test, setEnabled };
}

/** Budgets (REQ-417); each change also writes an audit event, so the audit list goes stale. */
export function useAiBudgets() {
  const { client } = useApi();
  const cache = useQueryClient();
  const budgets = useQuery({
    queryKey: queryKeys.aiBudgets(),
    queryFn: ({ signal }) => getAiBudgets(client, signal),
  });
  const changed = async (): Promise<void> => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.aiBudgets() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  };
  const save = useMutation({
    mutationFn: (update: AiBudgetUpdate) => putAiBudget(client, update),
    onSuccess: changed,
  });
  const remove = useMutation({
    mutationFn: (key: AiBudgetKeyQuery) => deleteAiBudget(client, key),
    onSuccess: changed,
  });
  return { budgets, save, remove };
}
