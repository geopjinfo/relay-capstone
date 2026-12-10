import { QueryClient, hashKey, type QueryKey } from '@tanstack/react-query';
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
}

const OPERATOR = queryKeys.operator()[0];

const scopes = new WeakMap<QueryClient, Scope>();

function scopedHash(scope: Scope, key: QueryKey): string {
  return key[0] === OPERATOR ? hashKey(key) : hashKey([{ workspace: scope.workspace }, ...key]);
}

/**
 * Every query's identity carries the workspace it was read for (REQ-718). Keys stay as the hooks
 * write them; the hash adds the workspace, so the same key in two workspaces is two cache
 * entries and a read that answers after a switch lands in an entry nothing shows any more.
 * `workspace` is this tab's pick, or null while the api serves its last used one.
 */
export function createQueryClient(workspace: string | null = null): QueryClient {
  const scope: Scope = { workspace: workspace ?? '' };
  const client = new QueryClient({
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
 * Points the cache at another workspace (REQ-718). Each page's query moves to its entry in the
 * new workspace and reads it there; the old entries go, along with any read still in flight, so
 * coming back reads afresh. A page is moved directly rather than on its next render, because a
 * page that only looks at a field the move doesn't change (still loading, say) wouldn't render
 * and would sit on the old entry. The operator's reads stay: each support read writes audit rows.
 */
export function moveCacheToWorkspace(client: QueryClient, workspace: string | null): void {
  const scope = scopes.get(client);
  if (scope === undefined) return;
  scope.workspace = workspace ?? '';
  const cache = client.getQueryCache();
  for (const query of cache.findAll({ predicate: outsideOperator })) {
    for (const observer of [...query.observers]) {
      observer.setOptions({
        ...observer.options,
        queryHash: scopedHash(scope, query.queryKey),
      });
    }
    cache.remove(query);
  }
}
