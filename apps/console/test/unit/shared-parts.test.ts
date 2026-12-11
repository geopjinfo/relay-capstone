import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../src', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) ? [path] : [];
  });
}

const files = sources(src).map((path) => ({
  path: relative(src, path).split('\\').join('/'),
  text: readFileSync(path, 'utf8'),
}));

/** Files whose text matches, other than the shared home itself. */
function copies(pattern: RegExp, home: string): string[] {
  return files.filter((f) => f.path !== home && pattern.test(f.text)).map((f) => f.path);
}

describe('shared console parts (REQ-795)', () => {
  it('REQ-795: plural is defined only in app/format.ts', () => {
    expect(copies(/\b(?:const|function)\s+plural\b/, 'app/format.ts')).toEqual([]);
  });

  it('REQ-795: micros are split into dollars only in app/format.ts', () => {
    expect(copies(/\.slice\(\s*-6\s*\)/, 'app/format.ts')).toEqual([]);
  });
});
