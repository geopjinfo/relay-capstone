import {
  MutationCache,
  QueryClient,
  hashKey,
  type Mutation,
  type MutationMeta,
  type QueryKey,
} from '@tanstack/react-query';
import { ApiError } from '../api/api-fetch.js';
import { outsideOperator, queryKeys } from '../hooks/query-keys.js';

const MAX_RETRIES = 2;

/** Network errors, timeouts and 503 are worth another try; a 4xx never is (REQ-036, SAD 5.3). */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_RETRIES || !(error instanceof ApiError)) return false;
  return error.kind !== 'http' || error.status === 503;
}

export function retryDelay(attempt: number, error: unknown): number {
  if (error instanceof ApiError && error.retryAfterMs !== null) return error.retryAfterMs;
  return Math.min(1000 * 2 ** attempt, 8000);
}

interface Scope {
  workspace: string;
  /** Counts moves, so a write held across a call can tell that a move happened, even A to B to A. */
  moves: number;
}

const OPERATOR = queryKeys.operator()[0];

const scopes = new WeakMap<QueryClient, Scope>();

function scopedHash(scope: Scope, key: QueryKey): string {
  return key[0] === OPERATOR ? hashKey(key) : hashKey([{ workspace: scope.workspace }, ...key]);
}

const NOTHING = (): undefined => undefined;

type CachedMutation = Mutation<unknown, unknown>;

/**
 * A mutation that started in another workspace loses its own callbacks (REQ-718): its answer
 * belongs to the workspace that was left, and a callback that writes the cache would write it
 * under this one. The call itself stands, and `mutateAsync` still answers. Done from the cache's
 * own callbacks, which run just before the mutation's, because the page's hook puts the options
 * back on every render. INSTALL_WIDE mutations (the operator's) keep theirs.
 */
function quietIfMoved(
  scope: Scope,
  started: WeakMap<CachedMutation, number>,
  mutation: CachedMutation,
): void {
  if (mutation.meta?.['installWide'] === true) return;
  if (started.get(mutation) === scope.moves) return;
  mutation.setOptions({
    ...mutation.options,
    onSuccess: NOTHING,
    onError: NOTHING,
    onSettled: NOTHING,
  });
}

/**
 * Every query's identity carries the workspace it was read for (REQ-718). Keys stay as the hooks
 * write them; the hash adds the workspace, so the same key in two workspaces is two cache
 * entries and a read that answers after a switch lands in an entry nothing shows any more.
 * `workspace` is this tab's pick, or null while the api serves its last used one.
 */
export function createQueryClient(workspace: string | null = null): QueryClient {
  const scope: Scope = { workspace: workspace ?? '', moves: 0 };
  const started = new WeakMap<CachedMutation, number>();
  const quiet = (mutation: CachedMutation): void => {
    quietIfMoved(scope, started, mutation);
  };
  const client = new QueryClient({
    mutationCache: new MutationCache({
      onMutate: (_variables, mutation) => {
        started.set(mutation, scope.moves);
      },
      onSuccess: (_data, _variables, _result, mutation) => {
        quiet(mutation);
      },
      onError: (_error, _variables, _result, mutation) => {
        quiet(mutation);
      },
      onSettled: (_data, _error, _variables, _result, mutation) => {
        quiet(mutation);
      },
    }),
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        retryDelay,
        staleTime: 0,
        // The operator's reads belong to the install, not a workspace (REQ-781): one identity.
        queryKeyHashFn: (key: QueryKey) => scopedHash(scope, key),
      },
      // Approve, reject and cancel are sent once; a retry could double a decision.
      mutations: { retry: 0 },
    },
  });
  scopes.set(client, scope);
  return client;
}

/** The workspace the cache reads for, '' while the api serves its last used one. */
export function cacheWorkspace(client: QueryClient): string {
  return scopes.get(client)?.workspace ?? '';
}

/**
 * For a write that waits on a call before it touches the cache (REQ-718): true until the cache
 * moves to another workspace, after which the answer belongs to the workspace that was left.
 */
export function staysInWorkspace(client: QueryClient): () => boolean {
  const scope = scopes.get(client);
  const at = scope?.moves ?? 0;
  return () => (scope?.moves ?? 0) === at;
}

/**
 * For `placeholderData` (REQ-718): whether the query a placeholder would come from was read in
 * the workspace the cache reads for now. A page keeps its previous answer while the next loads,
 * but never one from the workspace it just left.
 */
export function fromThisWorkspace(
  client: QueryClient,
  query: { queryKey: QueryKey; queryHash: string } | undefined,
): boolean {
  const scope = scopes.get(client);
  if (query === undefined || scope === undefined) return query !== undefined;
  return query.queryHash === scopedHash(scope, query.queryKey);
}

/** Meta for a mutation whose cache writes are install-wide (the operator's), kept across a move. */
export const INSTALL_WIDE: MutationMeta = { installWide: true };

/**
 * Points the cache at another workspace (REQ-718).
 * - Each page's query moves to its entry in the new workspace and reads it there. A page is
 *   moved directly rather than on its next render, because a page that only looks at a field the
 *   move doesn't change (still loading, say) wouldn't render and would sit on the old entry. Its
 *   placeholder is dropped, so a page that keeps its previous answer doesn't show the old one.
 * - The old entries go, along with any read still in flight, so coming back reads afresh.
 * - A mutation still in flight keeps its call but loses its callbacks (see quietIfMoved).
 * The operator's reads and INSTALL_WIDE mutations stay: they belong to the install.
 */
export function moveCacheToWorkspace(client: QueryClient, workspace: string | null): void {
  const scope = scopes.get(client);
  if (scope === undefined) return;
  scope.workspace = workspace ?? '';
  scope.moves += 1;
  const cache = client.getQueryCache();
  for (const query of cache.findAll({ predicate: outsideOperator })) {
    for (const observer of [...query.observers]) {
      const moved = { ...observer.options, queryHash: scopedHash(scope, query.queryKey) };
      observer.setOptions(
        observer.options.placeholderData === undefined
          ? moved
          : { ...moved, placeholderData: NOTHING },
      );
    }
    cache.remove(query);
  }
}
