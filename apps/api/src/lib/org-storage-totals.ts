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
 * Concurrent misses share one read, and a read failure `remember` picks (the read's timeout) is
 * answered again for 30 s without a scan.
 */
export function createOrgStorageTotals(deps: {
  readonly cache: Cache<OrgStorageTotal>;
  readonly now?: () => number;
  /** Which read failures to answer again without scanning; others are thrown once and forgotten. */
  readonly remember?: (err: unknown) => boolean;
}): OrgStorageTotals {
  const now = deps.now ?? Date.now;
  const remember = deps.remember ?? (() => false);
  // One scan per org at a time; concurrent misses share it.
  const inFlight = new Map<string, { readonly read: Promise<number>; readonly gen: number }>();
  // Bumped by invalidate, so a read that started before a delete is neither shared nor kept.
  const generations = new Map<string, number>();
  const genOf = (orgId: string) => generations.get(orgId) ?? 0;
  // A remembered failure (the read's timeout) is answered again without scanning, so a slow
  // org's writes, the public capture route's included, can't each start a 5 s scan.
  const failed = new Map<string, { readonly error: unknown; readonly until: number }>();
  function read(orgId: string, scan: () => Promise<number>, gen: number): Promise<number> {
    const shared = inFlight.get(orgId);
    if (shared !== undefined && shared.gen === gen) return shared.read;
    const pending = scan().finally(() => {
      if (inFlight.get(orgId)?.read === pending) inFlight.delete(orgId);
    });
    inFlight.set(orgId, { read: pending, gen });
    return pending;
  }
  return {
    async used(orgId, scan) {
      const hit = deps.cache.get(orgId);
      if (hit !== undefined) return hit.used;
      const recent = failed.get(orgId);
      if (recent !== undefined) {
        if (recent.until > now()) throw recent.error;
        failed.delete(orgId);
      }
      const gen = genOf(orgId);
      let used: number;
      try {
        used = await read(orgId, scan, gen);
      } catch (err) {
        if (remember(err) && genOf(orgId) === gen) {
          failed.set(orgId, { error: err, until: now() + ORG_STORAGE_FAILED_MS });
          // Pruned as failures come in: at most the orgs whose reads failed in the last 30 s.
          for (const [id, f] of failed) if (f.until <= now()) failed.delete(id);
        }
        throw err;
      }
      // A delete landed while this read ran: answer it, but don't keep a total from before it.
      if (genOf(orgId) !== gen) return used;
      // Another check filled it while this one read: keep its expiry and its counted writes.
      const meanwhile = deps.cache.get(orgId);
      if (meanwhile !== undefined) return Math.max(used, meanwhile.used);
      deps.cache.put(orgId, { used, expiresAt: now() + ORG_STORAGE_TTL_MS }, ORG_STORAGE_TTL_MS);
      return used;
    },
    invalidate(orgId) {
      deps.cache.invalidate(orgId);
      failed.delete(orgId);
      inFlight.delete(orgId);
      // One number per org that ever deleted; never reset, or a read from before could match again.
      generations.set(orgId, genOf(orgId) + 1);
    },
    add(orgId, bytes) {
      // Shrinking writes go to invalidate instead (countingStorage); nothing to take off here.
      if (bytes <= 0) return;
      const hit = deps.cache.get(orgId);
      if (hit === undefined) return;
      const left = hit.expiresAt - now();
      if (left > 0)
        deps.cache.put(orgId, { used: hit.used + bytes, expiresAt: hit.expiresAt }, left);
    },
  };
}
