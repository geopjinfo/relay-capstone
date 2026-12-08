import type {
  AiBudgetKeyQuery,
  AiBudgetUpdate,
  AiDefaultRouteWrite,
  GatewayKeyInput,
  MintedGatewayKey,
} from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import {
  deleteAiBudget,
  getConnectionHealth,
  getAiBudgets,
  getDefaultRoute,
  getRouteGates,
  getRouteHistory,
  getRunKey,
  listConnectionModels,
  listGatewayKeys,
  mintGatewayKey,
  listProviderConnections,
  listRoutes,
  mintRunKey,
  putAiBudget,
  putDefaultRoute,
  registerProviderConnection,
  retireRoute,
  revokeGatewayKey,
  saveRoute,
  setProviderConnectionEnabled,
  testProviderConnection,
  testRoute,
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

/**
 * The workspace's run key (REQ-416). A workspace that never minted one answers 404, which reads as
 * "none yet", not as an error. Minting replaces the key the next routed step reads.
 */
export function useRunKey() {
  const { client } = useApi();
  const cache = useQueryClient();
  const key = useQuery({
    queryKey: queryKeys.aiRunKey(),
    queryFn: async ({ signal }) => {
      try {
        return await getRunKey(client, signal);
      } catch (error) {
        // The only 404 a mounted card can get: RunRouting renders it only with RELAY_SECRETS on.
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
  });
  const mint = useMutation({
    mutationFn: () => mintRunKey(client),
    onSuccess: async (minted) => {
      cache.setQueryData(queryKeys.aiRunKey(), minted);
      await cache.invalidateQueries({ queryKey: queryKeys.audit() });
    },
    // A 409 means another admin is minting or just minted: reload, so the next click is a
    // replace that asks first rather than a silent second mint.
    onError: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.aiRunKey() });
    },
  });
  return { key, mint };
}

/** One test prompt through a route (REQ-426); each test writes an audit row. */
export function useRouteTest() {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (alias: string) => testRoute(client, alias),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: queryKeys.audit() });
    },
  });
}

/** The workspace default route (REQ-416 part four, D-1642). A stale version reloads it. */
export function useDefaultRoute() {
  const { client } = useApi();
  const cache = useQueryClient();
  const current = useQuery({
    queryKey: queryKeys.aiDefaultRoute(),
    queryFn: ({ signal }) => getDefaultRoute(client, signal),
  });
  const save = useMutation({
    mutationFn: (write: AiDefaultRouteWrite) => putDefaultRoute(client, write),
    onSuccess: async (saved) => {
      cache.setQueryData(queryKeys.aiDefaultRoute(), saved);
      await cache.invalidateQueries({ queryKey: queryKeys.audit() });
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.code === 'revision_conflict') {
        await cache.invalidateQueries({ queryKey: queryKeys.aiDefaultRoute() });
      }
    },
  });
  return { current, save };
}

/**
 * The builder's route choices for AI steps (REQ-416 part four): the workspace's routes and its
 * default. Read only when the api serves routes, so other profiles call nothing.
 */
export function useRouteChoices(enabled: boolean) {
  const { client } = useApi();
  const routes = useQuery({
    queryKey: queryKeys.aiRoutes(),
    queryFn: ({ signal }) => listRoutes(client, signal),
    enabled,
  });
  const fallback = useQuery({
    queryKey: queryKeys.aiDefaultRoute(),
    queryFn: ({ signal }) => getDefaultRoute(client, signal),
    enabled,
  });
  return { routes, fallback };
}

/** The route gates (REQ-501), read only where eval suites are on: elsewhere the route is 404. */
export function useRouteGates(enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.aiRouteGates(),
    queryFn: ({ signal }) => getRouteGates(client, signal),
    enabled,
  });
}

/**
 * Gateway keys for apps outside Relay (REQ-423). `mint` is a plain call, not a mutation, so the
 * one-time key never sits in mutation variables, results or devtools; the caller holds it in
 * component state until the person is done with it. Each change writes an audit row.
 */
export function useGatewayKeys() {
  const { client } = useApi();
  const cache = useQueryClient();
  const keys = useQuery({
    queryKey: queryKeys.aiGatewayKeys(),
    queryFn: ({ signal }) => listGatewayKeys(client, signal),
  });
  const changed = async (): Promise<void> => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.aiGatewayKeys() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  };
  const mint = async (input: GatewayKeyInput): Promise<MintedGatewayKey> => {
    const made = await mintGatewayKey(client, input);
    void changed();
    return made;
  };
  const revoke = useMutation({
    mutationFn: (keyId: string) => revokeGatewayKey(client, keyId),
    onSuccess: changed,
  });
  // A revoke that answers 404 means the list on screen is stale.
  const refresh = (): Promise<void> => changed();
  return { keys, mint, revoke, refresh };
}
