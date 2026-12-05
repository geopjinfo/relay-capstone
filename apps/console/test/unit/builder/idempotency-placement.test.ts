import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LAZY_GROUPS } from '../../../bundle-budget.js';

const SRC = join(import.meta.dirname, '../../../src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : /\.tsx?$/.test(e.name)
        ? [join(dir, e.name)]
        : [],
  );
}

describe('idempotency badge placement (REQ-480)', () => {
  it('REQ-480: only builder modules import the badge code, so it never reaches the first load', () => {
    const importers = sources(SRC)
      .filter((f) =>
        /from '(@relay\/contract\/idempotency|\.\/idempotency-badge\.js)'/.test(
          readFileSync(f, 'utf8'),
        ),
      )
      .map((f) => relative(SRC, f).split('\\').join('/'));
    expect(importers.length).toBeGreaterThan(0);
    for (const path of importers) expect(path).toMatch(/^builder\//);
    const builder = LAZY_GROUPS.find((g) => g.name === 'builder');
    expect(builder?.modules).toContain('src/builder/');
  });
});
