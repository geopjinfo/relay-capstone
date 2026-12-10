import { Resolver } from 'node:dns/promises';

// No such name or no TXT there is an answer (none found); anything else is DNS not answering.
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA']);

/** Each TXT record at a name, its strings joined; `unreadable` when DNS gave no trusted answer. */
export interface TxtLookup {
  txt(name: string): Promise<readonly string[] | 'unreadable'>;
}

/** TXT lookups for domain proof (REQ-736), each bounded so a slow resolver can't hold a request. */
export function createTxtResolver(opts: { readonly timeoutMs: number }): TxtLookup {
  return {
    async txt(name) {
      const resolver = new Resolver({ timeout: opts.timeoutMs, tries: 2 });
      try {
        const records = await resolver.resolveTxt(name);
        // A long record arrives as several strings; DNS means them joined.
        return records.map((parts) => parts.join(''));
      } catch (err) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : null;
        if (typeof code === 'string' && NO_RECORD.has(code)) return [];
        return 'unreadable';
      } finally {
        resolver.cancel();
      }
    },
  };
}
