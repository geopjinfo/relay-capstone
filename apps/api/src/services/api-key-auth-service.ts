import type { ApiKeyEnv } from '@relay/contract';
import type { ApiKeyRepository } from '@relay/db';
import type { Logger } from '../observability/logger.js';
import type { ApiKeyVerifier } from '../routes/auth-prehandler.js';

/** `last_used_at` moves at most once a minute per key (REQ-212), so a busy key isn't a hot row. */
export const TOUCH_DEBOUNCE_SECONDS = 60;
// Past this many remembered keys the memo is cleared; it only saves queries, the SQL debounces too.
const MEMO_LIMIT = 10_000;

export interface ApiKeyAuthDeps {
  readonly keys: Pick<ApiKeyRepository, 'findUsable' | 'touch'>;
  readonly env: ApiKeyEnv;
  readonly servedWorkspaceId: string;
  readonly logger: Pick<Logger, 'warn'>;
  /** For tests; Date.now otherwise. */
  readonly now?: () => number;
}

/**
 * The key lookup behind the platform hook. Every request reads the key row, so a revoke takes
 * effect on the next request; there is no cache to go stale. The use stamp is debounced twice:
 * in memory per process, and in SQL across processes.
 */
export function createApiKeyAuth(deps: ApiKeyAuthDeps): ApiKeyVerifier {
  const now = deps.now ?? Date.now;
  const lastTouch = new Map<string, number>();
  return {
    env: deps.env,
    servedWorkspaceId: deps.servedWorkspaceId,
    find: (hash) => deps.keys.findUsable(hash),
    touch(keyId) {
      const t = now();
      const prev = lastTouch.get(keyId);
      if (prev !== undefined && t - prev < TOUCH_DEBOUNCE_SECONDS * 1_000) return;
      if (lastTouch.size >= MEMO_LIMIT) lastTouch.clear();
      lastTouch.set(keyId, t);
      deps.keys.touch(keyId, TOUCH_DEBOUNCE_SECONDS).catch((err: unknown) => {
        deps.logger.warn({ err, api_key_id: keyId }, 'could not record api key use');
      });
    },
  };
}
