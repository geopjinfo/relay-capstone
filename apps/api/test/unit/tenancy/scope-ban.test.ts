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
// Each count is the file's uses today, import line included (D-2946).
const ALLOWED = new Map([
  // The AI gateway's one-workspace routes, key store and event stream until REQ-715 moves them.
  ['wiring.ts', 5],
  // The trial sweep moved here from wiring.ts with its two uses (D-2917).
  ['wiring/jobs.ts', 2],
  ['main.ts', 2],
  ['key-create.ts', 2],
  ['user-access.ts', 2],
]);

describe('DEFAULT_SCOPE ban', () => {
  it('REQ-711: only the composition root and the command-line tools name DEFAULT_SCOPE, each exactly as often as allowed', () => {
    const found = new Map<string, number>();
    for (const file of files(src)) {
      const n = readFileSync(file, 'utf8').match(/\bDEFAULT_SCOPE\b/g)?.length ?? 0;
      if (n > 0) found.set(relative(src, file).split(sep).join('/'), n);
    }
    // Exact both ways: a new use fails, and so does a removed one until its allowance comes down,
    // so the table never keeps slack a later use could spend unseen.
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(ALLOWED));
  });
});
