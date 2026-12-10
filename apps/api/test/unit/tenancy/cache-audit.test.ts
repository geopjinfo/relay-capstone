import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../../src', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

// Every long-lived cache in the api, with why one tenant can't read another's entry (REQ-716).
// A new cache fails here until it is listed with its reason.
const REVIEWED = new Map([
  // Keyed by method and route pattern; permissions are the same table for every workspace.
  ['app.ts', 1],
  // Settings: keyed by the workspace read at each call (D-2004). Session lastTouch: keyed by
  // the session token hash, unique across the install. Catalog: the node catalog files, the
  // same for every tenant; per-tenant enablement would need its own key. Org rate plans: keyed
  // by the workspace read at each call, like the settings (REQ-756).
  ['wiring.ts', 4],
]);

describe('per-tenant caches', () => {
  it('REQ-716: every api memory cache is reviewed for per-workspace keys', () => {
    const found = new Map<string, number>();
    for (const file of files(src)) {
      const n = readFileSync(file, 'utf8').match(/\bcreateMemoryCache\(/g)?.length ?? 0;
      if (n > 0) found.set(relative(src, file), n);
    }
    for (const [file, n] of found) expect(n, file).toBeLessThanOrEqual(REVIEWED.get(file) ?? 0);
  });
});
