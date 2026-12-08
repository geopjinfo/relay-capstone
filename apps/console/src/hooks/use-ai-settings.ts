import type { AiBudgetKeyQuery, AiBudgetUpdate } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import {
  deleteAiBudget,
  getConnectionHealth,
  getAiBudgets,
  getRouteHistory,
  listConnectionModels,
  listProviderConnections,
  listRoutes,
  putAiBudget,
  registerProviderConnection,
  retireRoute,
  saveRoute,
  setProviderConnectionEnabled,
  testProviderConnection,
  type ProviderConnection,
  type ProviderConnectionInput,
  type RouteInput,
} from '../api/ai-settings.js';
import { queryKeys } from './query-keys.js';

export type {
  ConnectionHealth,
  ConnectionHealthList,
  ProviderConnection,
} from '../api/ai-settings.js';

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

/** The gateway's view of each connection (REQ-421), kept fresh while Admin is open. */
export function useConnectionHealth(enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiConnectionHealth(),
    queryFn: ({ signal }) => getConnectionHealth(client, signal),
    enabled,
    refetchInterval: HEALTH_REFRESH_MS,
  });
}

const HEALTH_REFRESH_MS = 15_000;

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

/**
 * Routes (REQ-415). A save or retire writes an audit row and changes the route's history, so
 * both go stale; the list is refreshed rather than patched, since the api sorts it.
 */
export function useAiRoutes() {
  const { client } = useApi();
  const cache = useQueryClient();
  const routes = useQuery({
    queryKey: queryKeys.aiRoutes(),
    queryFn: ({ signal }) => listRoutes(client, signal),
  });
  const changed = async (): Promise<void> => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.aiRoutes() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  };
  // A conflict means the list is behind the gateway: reload it so the next try starts from the
  // latest version instead of repeating the stale one.
  const stale = async (error: unknown): Promise<void> => {
    if (error instanceof ApiError && error.code === 'route_version_conflict') {
      await cache.invalidateQueries({ queryKey: queryKeys.aiRoutes() });
    }
  };
  const save = useMutation({
    mutationFn: ({ alias, input }: { alias: string; input: RouteInput }) =>
      saveRoute(client, alias, input),
    onSuccess: changed,
    onError: stale,
  });
  const retire = useMutation({
    mutationFn: ({ alias, expectedVersion }: { alias: string; expectedVersion: number }) =>
      retireRoute(client, alias, expectedVersion),
    onSuccess: changed,
    onError: stale,
  });
  return { routes, save, retire };
}

export function useRouteHistory(alias: string, enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiRoute(alias),
    queryFn: ({ signal }) => getRouteHistory(client, alias, signal),
    enabled,
  });
}

/** A connection's models that can return structured output: the only ones a route step takes. */
export function useStructuredModels(connectionId: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiModels(connectionId),
    queryFn: ({ signal }) => listConnectionModels(client, connectionId, signal),
    enabled: connectionId !== '',
    select: (models) => models.filter((m) => m.structuredOutput).map((m) => m.model),
  });
}
