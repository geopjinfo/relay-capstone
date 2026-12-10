import { Resolver } from 'node:dns/promises';

// No such name or no TXT there is an answer (none found); anything else is DNS not answering.
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA']);

/** Each TXT record at a name, its strings joined; `unreadable` when DNS gave no trusted answer. */
export interface TxtLookup {
  txt(name: string): Promise<readonly string[] | 'unreadable'>;
}

/**
 * TXT lookups for domain proof (REQ-736). `timeoutMs` bounds the whole lookup, not one try:
 * c-ares backs off per server, so a per-try timeout alone can hold a request several times over.
 */
export function createTxtResolver(opts: {
  readonly timeoutMs: number;
  /** `ip[:port]` servers instead of the system's, for tests. */
  readonly servers?: readonly string[];
}): TxtLookup {
  return {
    async txt(name) {
      const resolver = new Resolver({ timeout: opts.timeoutMs, tries: 1 });
      if (opts.servers !== undefined) resolver.setServers([...opts.servers]);
      // Cancelling fails the pending query with ECANCELLED, which reads as unreadable.
      const timer = setTimeout(() => {
        resolver.cancel();
      }, opts.timeoutMs);
      try {
        const records = await resolver.resolveTxt(name);
        // A long record arrives as several strings; DNS means them joined.
        return records.map((parts) => parts.join(''));
      } catch (err) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : null;
        if (typeof code === 'string' && NO_RECORD.has(code)) return [];
        return 'unreadable';
      } finally {
        clearTimeout(timer);
        resolver.cancel();
      }
    },
  };
}
