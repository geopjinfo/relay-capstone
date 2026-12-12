import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../../src', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

// The composition root and the one-off command-line tools, which act as the install's own
// workspace by design. Anything else must take the request's scope (REQ-711).
const ALLOWED = new Map([
  // Background sweeps and the AI gateway's one-workspace routes until REQ-715 moves them.
  ['wiring.ts', 9],
  // The trial sweep moved here from wiring.ts with its two uses (D-2917).
  ['wiring/jobs.ts', 2],
  ['main.ts', 2],
  ['key-create.ts', 2],
  ['secret-put.ts', 4],
  ['user-access.ts', 3],
]);

describe('DEFAULT_SCOPE ban', () => {
  it('REQ-711: only the composition root and the command-line tools name DEFAULT_SCOPE', () => {
    const found = new Map<string, number>();
    for (const file of files(src)) {
      const n = readFileSync(file, 'utf8').match(/\bDEFAULT_SCOPE\b/g)?.length ?? 0;
      if (n > 0) found.set(relative(src, file).split(sep).join('/'), n);
    }
    // A new use, even in an allowed file, fails: the count may only go down.
    for (const [file, n] of found) expect(n, file).toBeLessThanOrEqual(ALLOWED.get(file) ?? 0);
  });
});
