import type { Cache } from '@relay/platform';

const DEFAULT_MAX_ENTRIES = 10_000;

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
  const maxEntries = clearAtCapacity ?? DEFAULT_MAX_ENTRIES;
  let nextExpiry = Infinity;
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (entry.expiresAt === undefined || now() < entry.expiresAt) return entry.value;
      entries.delete(key);
      return undefined;
    },
    put(key, value, ttlMs) {
      const time = now();
      // Avoid scanning the map on writes until an entry can have expired.
      if (time >= nextExpiry) {
        nextExpiry = Infinity;
        for (const [entryKey, entry] of entries) {
          if (entry.expiresAt === undefined) continue;
          if (entry.expiresAt <= time) entries.delete(entryKey);
          else nextExpiry = Math.min(nextExpiry, entry.expiresAt);
        }
      }

      const expiresAt = ttlMs === undefined ? undefined : time + ttlMs;
      if (expiresAt !== undefined && !(expiresAt > time)) {
        entries.delete(key);
        return;
      }

      if (entries.size >= maxEntries) {
        if (clearAtCapacity !== undefined) {
          entries.clear();
          nextExpiry = Infinity;
        } else if (!entries.has(key)) {
          const oldest = entries.keys().next();
          if (!oldest.done) entries.delete(oldest.value);
        }
      }
      entries.set(key, { value, expiresAt });
      if (expiresAt !== undefined) nextExpiry = Math.min(nextExpiry, expiresAt);
    },
    invalidate(key) {
      entries.delete(key);
    },
  };
}
