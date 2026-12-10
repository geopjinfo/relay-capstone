import type { Cache } from '@relay/platform';

/** An org's stored bytes as last read, plus what this process wrote since, until it expires. */
export interface OrgStorageTotal {
  readonly used: number;
  readonly expiresAt: number;
}

export interface OrgStorageTotals {
  /** The org's stored bytes: the cached total within the TTL, else `read()`, which is then kept. */
  used(orgId: string, read: () => Promise<number>): Promise<number>;
  /** Counts a committed write's bytes in the org's cached total; no entry, nothing to count in. */
  add(orgId: string, bytes: number): void;
  /** Drops the org's cached total so the next check reads it afresh, after storage shrank. */
  invalidate(orgId: string): void;
}

/** How long an org's storage total is kept per process (REQ-752 part four, D-2322). */
export const ORG_STORAGE_TTL_MS = 60_000;

/** After a failed read, writes for that org fail fast this long, as the 503's Retry-After says. */
export const ORG_STORAGE_FAILED_MS = 30_000;

/**
 * The org's storage total for the plan's storage check, read once a minute per process rather
 * than scanned on every write (D-2322). A write adds its own bytes once it commits, so writes
 * through this process can't pass the limit within the TTL; other processes' writes and deletes
 * show at the next read, while this process's own deletes and shrinking saves drop the entry.
 * Concurrent misses share one read, and a failed read is answered again for 30 s without a scan.
 */
export function createOrgStorageTotals(deps: {
  readonly cache: Cache<OrgStorageTotal>;
  readonly now?: () => number;
}): OrgStorageTotals {
  const now = deps.now ?? Date.now;
  // One scan per org at a time; concurrent misses share it.
  const inFlight = new Map<string, Promise<number>>();
  // A failed read (usually its timeout) is answered again without scanning, so a slow org's
  // writes, the public capture route's included, can't each start a 5 s scan.
  const failed = new Map<string, { readonly error: unknown; readonly until: number }>();
  async function fresh(orgId: string, read: () => Promise<number>): Promise<number> {
    const shared = inFlight.get(orgId);
    if (shared !== undefined) return shared;
    const pending = read().finally(() => inFlight.delete(orgId));
    inFlight.set(orgId, pending);
    try {
      return await pending;
    } catch (err) {
      failed.set(orgId, { error: err, until: now() + ORG_STORAGE_FAILED_MS });
      // Bounded like the cache: an old failure is dropped once it has expired.
      for (const [id, f] of failed) if (f.until <= now()) failed.delete(id);
      throw err;
    }
  }
  return {
    async used(orgId, read) {
      const hit = deps.cache.get(orgId);
      if (hit !== undefined) return hit.used;
      const recent = failed.get(orgId);
      if (recent !== undefined) {
        if (recent.until > now()) throw recent.error;
        failed.delete(orgId);
      }
      const used = await fresh(orgId, read);
      // Another check filled it while this one read: keep its expiry and its counted writes.
      const meanwhile = deps.cache.get(orgId);
      if (meanwhile !== undefined) return Math.max(used, meanwhile.used);
      deps.cache.put(orgId, { used, expiresAt: now() + ORG_STORAGE_TTL_MS }, ORG_STORAGE_TTL_MS);
      return used;
    },
    invalidate(orgId) {
      deps.cache.invalidate(orgId);
      failed.delete(orgId);
    },
    add(orgId, bytes) {
      // A shrinking write isn't taken off: the total stays high until the next read.
      if (bytes <= 0) return;
      const hit = deps.cache.get(orgId);
      if (hit === undefined) return;
      const left = hit.expiresAt - now();
      if (left > 0)
        deps.cache.put(orgId, { used: hit.used + bytes, expiresAt: hit.expiresAt }, left);
    },
  };
}
