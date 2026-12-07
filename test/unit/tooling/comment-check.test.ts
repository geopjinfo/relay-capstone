import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkComments, commentCheck } from '../../../scripts/comment-check.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const lines = (...l: string[]): string => l.join('\n');

describe('comment check (CODING_STANDARDS §14)', () => {
  it.each([
    ['// ----------', 'banner'],
    ['// ===== Handlers =====', 'banner'],
    ['/*\n * ********\n */', 'banner'],
    ['// This function returns the run.', 'say why'],
    ['/** This class wraps the pool. */', 'say why'],
    ['// TODO fix later', 'TODO'],
    ['// TODO: remove after v2', 'TODO'],
    ['// FIXME: flaky', 'TODO'],
    ['export const x = 1; // HACK around the driver', 'TODO'],
  ])('REQ-651: rejects %j', (code, words) => {
    const problems = checkComments(code, 'apps/api/src/x.ts');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(words);
  });

  it.each([
    '// lease_version guards against a reclaimed run being overwritten',
    '// TODO(REQ-103): enforce the wall-clock cap once limits land',
    '// TODO(D-1310): drop once the baseline is empty',
    '// eslint-disable-next-line no-control-regex',
    '/** Thin wrapper: the driver throws on an empty batch. */',
    '// a - b, and x === y, are fine in prose',
    'export const s = "// TODO not a comment";',
    'export const re = /\\/\\/ TODO/;',
    'export const t = `/* ---------- */`;',
  ])('REQ-651: allows %j', (code) => {
    expect(checkComments(code, 'apps/api/src/x.ts')).toEqual([]);
  });

  it('REQ-651: names the line of the offending comment, inside a block comment too', () => {
    const code = lines('export const a = 1;', '/**', ' * Fine first line.', ' * TODO later', ' */');
    expect(checkComments(code, 'packages/db/src/x.ts')).toEqual([
      expect.stringMatching(/^packages\/db\/src\/x\.ts:4: /),
    ]);
  });

  it('REQ-651: reads JSX comments in console files', () => {
    const code = 'export const A = () => <div>{/* ---------- */}</div>;';
    expect(checkComments(code, 'apps/console/src/x.tsx')).toHaveLength(1);
  });

  // Parses every source file in the repo, which can pass 10 s on a runner busy with coverage.
  it('REQ-651: the repository passes', () => {
    expect(commentCheck(ROOT)).toEqual([]);
  }, 60_000);
});
