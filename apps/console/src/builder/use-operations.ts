import { useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { IntegrationOperation } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { queryKeys } from '../hooks/query-keys.js';
import { pinIn, type OperationPin } from './call-operation.js';

const seg = encodeURIComponent;

// Under the integration's key, so invalidating the integration covers its operations too.
const operationKey = (p: OperationPin) =>
  queryKeys.integrationOperation(p.integration, p.operation, p.version);

const operationPath = (p: OperationPin): string =>
  `/integrations/${seg(p.integration)}/operations/${seg(p.operation)}?version=${String(p.version)}`;

/** The pinned operation as the worker will read it: a version never changes once imported. */
export function usePinnedOperation(pin: OperationPin | null): UseQueryResult<IntegrationOperation> {
  const { client } = useApi();
  return useQuery({
    queryKey: pin === null ? ['integrations', '', 'operations'] : operationKey(pin),
    enabled: pin !== null,
    queryFn: async ({ signal }) => {
      if (pin === null) throw new Error('no operation is pinned');
      return (await client.request<IntegrationOperation>(operationPath(pin), { signal })).body;
    },
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });
}

/** Reads one operation through the shared cache, for picking it (its form decides what's kept). */
export function useFetchOperation(): (pin: OperationPin) => Promise<IntegrationOperation> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return (pin) =>
    queryClient.query({
      queryKey: operationKey(pin),
      queryFn: async ({ signal }) =>
        (await client.request<IntegrationOperation>(operationPath(pin), { signal })).body,
      staleTime: Infinity,
      gcTime: Infinity,
    });
}

/**
 * Each pinned operation's servers by step id, for the badge's vendor preset (D-1519). A step whose
 * read fails is left out, which can only lower its badge, never raise it.
 */
export function usePinnedServers(
  nodes: readonly { readonly id: string; readonly type: string; readonly params?: unknown }[],
): ReadonlyMap<string, readonly string[]> {
  const { client } = useApi();
  const pins = nodes.flatMap((n) => {
    const pin = n.type === 'call_operation' ? pinIn(n.params) : null;
    return pin === null ? [] : [{ id: n.id, pin }];
  });
  const results = useQueries({
    queries: pins.map(({ pin }) => ({
      queryKey: operationKey(pin),
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        (await client.request<IntegrationOperation>(operationPath(pin), { signal })).body,
      staleTime: Infinity,
      gcTime: Infinity,
      retry: false,
    })),
  });
  // A new map each render; the badge hook keeps its own result stable while nothing changes.
  return serversByStep(pins, results);
}

function serversByStep(
  pins: readonly { id: string }[],
  results: readonly { data?: IntegrationOperation | undefined }[],
): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  pins.forEach(({ id }, i) => {
    const servers = results[i]?.data?.servers;
    if (servers !== undefined) out.set(id, servers);
  });
  return out;
}
