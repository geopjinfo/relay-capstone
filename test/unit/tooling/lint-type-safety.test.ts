import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

let eslint: ESLint;
beforeAll(async () => {
  // The fixtures break the rules on purpose, so the repo-wide lint ignores them.
  eslint = new ESLint({ ignore: false });
  // The first typed lint builds the TypeScript program, which can pass 5 s on a loaded runner;
  // pay that here under its own budget so each case times only its own file.
  await eslint.lintFiles([fixture('as-const.ts')]);
}, 60_000);

async function ruleIds(name: string): Promise<string[]> {
  const [result] = await eslint.lintFiles([fixture(name)]);
  if (!result) throw new Error(`no lint result for ${name}`);
  const fatal = result.messages.filter((m) => m.fatal === true);
  expect(fatal).toEqual([]);
  return result.messages.filter((m) => m.severity === 2).map((m) => m.ruleId ?? '');
}

describe('type-safety lint rules', () => {
  it.each([
    ['explicit-any.ts', '@typescript-eslint/no-explicit-any'],
    ['non-null.ts', '@typescript-eslint/no-non-null-assertion'],
    ['ts-ignore.ts', '@typescript-eslint/ban-ts-comment'],
    ['as-cast.ts', '@typescript-eslint/consistent-type-assertions'],
    ['floating-promise.ts', '@typescript-eslint/no-floating-promises'],
    ['non-exhaustive-switch.ts', '@typescript-eslint/switch-exhaustiveness-check'],
    ['default-hides-variant.ts', '@typescript-eslint/switch-exhaustiveness-check'],
    ['src/sql-raw.ts', 'no-restricted-syntax'],
    ['src/sql-raw-bracket.ts', 'no-restricted-syntax'],
    ['src/default-export.ts', 'no-restricted-exports'],
    ['src/default-export-named.ts', 'no-restricted-exports'],
    ['src/default-export-from.ts', 'no-restricted-exports'],
    ['src/default-export-namespace.ts', 'no-restricted-exports'],
  ])('REQ-068: %s fails lint with %s', async (file, rule) => {
    expect(await ruleIds(file)).toContain(rule);
  });

  it('REQ-068: as const is still allowed', async () => {
    expect(await ruleIds('as-const.ts')).toEqual([]);
  });

  it('REQ-068: an exhaustive switch passes', async () => {
    expect(await ruleIds('clean.ts')).toEqual([]);
  });
});
