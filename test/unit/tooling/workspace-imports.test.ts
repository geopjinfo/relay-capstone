import { execFileSync } from 'node:child_process';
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

  it('resolves to source under the @relay/source condition (tsx, dev)', () => {
    expect(nodeResolve(name, ['@relay/source'])).toMatch(/\/src\/index\.ts$/);
  });

  it('resolves to the built dist for plain node (the image)', () => {
    expect(nodeResolve(name, [])).toMatch(/\/dist\/index\.js$/);
  });
});
