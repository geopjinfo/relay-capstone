/**
 * A fixed-window counter per key, held in this process (REQ-653). The trial runs one api, so a
 * process-local count is the whole count; with more replicas each one counts on its own.
 */
export interface WindowLimiter {
  /** Counts one call against every key, or none when any key is at its limit. */
  take(
    keys: readonly string[],
  ): { readonly ok: true } | { readonly ok: false; retryAfterSeconds: number };
}

export function createWindowLimiter(opts: {
  readonly limit: number;
  readonly windowMs: number;
  /** Keys kept at most; past it the oldest windows go first. */
  readonly maxKeys?: number;
  readonly now?: () => number;
}): WindowLimiter {
  const now = opts.now ?? Date.now;
  const maxKeys = opts.maxKeys ?? 10_000;
  // Insertion order is the order windows opened, so the first entries are the oldest.
  const windows = new Map<string, { start: number; count: number }>();

  const current = (key: string, at: number) => {
    const w = windows.get(key);
    if (w === undefined || at - w.start >= opts.windowMs) return { start: at, count: 0 };
    return w;
  };

  return {
    take(keys) {
      const at = now();
      const seen = keys.map((key) => ({ key, w: current(key, at) }));
      const full = seen.filter(({ w }) => w.count >= opts.limit);
      if (full.length > 0) {
        const opensAt = Math.max(...full.map(({ w }) => w.start + opts.windowMs));
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((opensAt - at) / 1_000)) };
      }
      for (const { key, w } of seen) {
        windows.delete(key);
        windows.set(key, { start: w.start, count: w.count + 1 });
      }
      while (windows.size > maxKeys) {
        const oldest = windows.keys().next();
        if (oldest.done === true) break;
        windows.delete(oldest.value);
      }
      return { ok: true };
    },
  };
}
