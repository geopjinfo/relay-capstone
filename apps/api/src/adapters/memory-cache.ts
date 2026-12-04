import type { Cache } from '@relay/platform';

interface MemoryCacheOptions {
  readonly now?: () => number;
  /** Drop the whole memo when full, matching the session activity debounce. */
  readonly clearAtCapacity?: number;
}

export function createMemoryCache<Value>({
  now = Date.now,
  clearAtCapacity,
}: MemoryCacheOptions = {}): Cache<Value> {
  const entries = new Map<string, { value: Value; expiresAt: number | undefined }>();
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (entry.expiresAt === undefined || now() < entry.expiresAt) return entry.value;
      entries.delete(key);
      return undefined;
    },
    put(key, value, ttlMs) {
      if (clearAtCapacity !== undefined && entries.size >= clearAtCapacity) entries.clear();
      entries.set(key, { value, expiresAt: ttlMs === undefined ? undefined : now() + ttlMs });
    },
    invalidate(key) {
      entries.delete(key);
    },
  };
}
