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
}

/** How long an org's storage total is kept per process (REQ-752 part four, D-2322). */
export const ORG_STORAGE_TTL_MS = 60_000;

/**
 * The org's storage total for the plan's storage check, read once a minute per process rather
 * than scanned on every write (D-2322). A write adds its own bytes once it commits, so writes
 * through this process can't pass the limit within the TTL; other processes' writes and any
 * deletes show at the next read. A failed read is not kept.
 */
export function createOrgStorageTotals(deps: {
  readonly cache: Cache<OrgStorageTotal>;
  readonly now?: () => number;
}): OrgStorageTotals {
  const now = deps.now ?? Date.now;
  return {
    async used(orgId, read) {
      const hit = deps.cache.get(orgId);
      if (hit !== undefined) return hit.used;
      const used = await read();
      // Another check filled it while this one read: keep its expiry and its counted writes.
      const meanwhile = deps.cache.get(orgId);
      if (meanwhile !== undefined) return Math.max(used, meanwhile.used);
      deps.cache.put(orgId, { used, expiresAt: now() + ORG_STORAGE_TTL_MS }, ORG_STORAGE_TTL_MS);
      return used;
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
