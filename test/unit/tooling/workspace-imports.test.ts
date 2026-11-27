import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const LIBRARIES = ['@relay/engine', '@relay/contract', '@relay/db', '@relay/clients'] as const;

function nodeResolve(name: string, conditions: readonly string[]): string {
  const args = [
    ...conditions.map((c) => `--conditions=${c}`),
    '--input-type=module',
    '-e',
    `process.stdout.write(import.meta.resolve(${JSON.stringify(name)}))`,
  ];
  return execFileSync(process.execPath, args, { encoding: 'utf8' });
}

// ADR-0001: a missing condition silently falls back to dist, so each path is checked.
describe.each(LIBRARIES)('%s', (name) => {
  it('resolves to source under Vitest', () => {
    expect(import.meta.resolve(name)).toMatch(/\/src\/index\.ts$/);
  });

  it('imports from source with no build step', async () => {
    await expect(import(name)).resolves.toBeTypeOf('object');
  });

  it('resolves to source under the @relay/source condition', () => {
    expect(nodeResolve(name, ['@relay/source'])).toMatch(/\/src\/index\.ts$/);
  });

  it('points plain node at dist/index.js (the image)', () => {
    expect(nodeResolve(name, [])).toMatch(/\/dist\/index\.js$/);
  });
});

const NODE_APPS = ['api', 'worker'] as const;

// tsx is the third place ADR-0001 names: without the flag, dev reads a stale dist.
describe.each(NODE_APPS)('apps/%s dev script', (app) => {
  it('runs tsx with the @relay/source condition', () => {
    const url = new URL(`../../../apps/${app}/package.json`, import.meta.url);
    const pkg: unknown = JSON.parse(readFileSync(url, 'utf8'));
    const dev =
      typeof pkg === 'object' && pkg !== null && 'scripts' in pkg
        ? JSON.stringify(pkg.scripts)
        : '';
    expect(dev).toMatch(/tsx [^"]*--conditions=@relay\/source/);
  });
});
