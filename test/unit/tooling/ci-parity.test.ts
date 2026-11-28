import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

/** The package.json scripts GitHub CI's check job runs, in order. */
function ciYmlScripts(): string[] {
  return [...read('.github/workflows/ci.yml').matchAll(/^\s*- run: pnpm (?:run )?([\w:]+)/gm)]
    .map((m) => m[1] ?? '')
    .filter((s) => s !== 'install');
}

/** The scripts ci-local.sh runs: the required loop plus each `pnpm run --silent <name>`. */
function ciLocalScripts(): string[] {
  const text = read('scripts/ci-local.sh');
  const loop = /^for s in ([\w: ]+); do/m.exec(text)?.[1]?.split(' ') ?? [];
  const single = [...text.matchAll(/pnpm run --silent ([\w:]+)/g)].map((m) => m[1] ?? '');
  return [...loop, ...single.filter((s) => s !== '"$s"')];
}

describe('ci parity', () => {
  it('D-176: ci.yml and ci-local.sh run the same package scripts, build included', () => {
    expect(new Set(ciYmlScripts())).toEqual(new Set(ciLocalScripts()));
    expect(ciYmlScripts()).toContain('build');
  });

  it('D-176: both build before they test, so tests see a fresh build', () => {
    for (const order of [ciYmlScripts(), ciLocalScripts()])
      expect(order.indexOf('build')).toBeLessThan(order.indexOf('test:coverage'));
  });

  it('D-264: both run the suite under the coverage floor, not bare', () => {
    for (const order of [ciYmlScripts(), ciLocalScripts()]) {
      expect(order).toContain('test:coverage');
      expect(order).not.toContain('test');
    }
  });
});
