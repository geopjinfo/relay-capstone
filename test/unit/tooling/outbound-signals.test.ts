import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PLACEHOLDER = 'new AbortController().signal';

/** Source files that may keep placeholder signals: the exact count, and why nothing can cancel them. */
const ALLOWED: Readonly<Record<string, { readonly count: number; readonly reason: string }>> = {
  'apps/prism-lite/src/services/gateway-service.ts': {
    count: 1,
    reason:
      'a direct service call without a request has no disconnect to tie to; the chat route always passes one',
  },
};

function occurrences(file: string): number {
  return readFileSync(`${ROOT}${file}`, 'utf8').split(PLACEHOLDER).length - 1;
}

function sourceFiles(): string[] {
  const listed = execFileSync('git', ['ls-files', '-z', 'apps', 'packages'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return listed
    .split('\0')
    .filter((f) => /\.(ts|tsx|mts|js|mjs)$/.test(f))
    .filter((f) => !/(^|\/)(test|tests|dist|node_modules)\//.test(f) && !/\.test\./.test(f));
}

describe('outbound call signals (REQ-073)', () => {
  it('REQ-073 (D-2662): no source file passes a signal nothing can abort beyond its allow-listed count', () => {
    const offenders = sourceFiles().filter((f) => occurrences(f) > (ALLOWED[f]?.count ?? 0));
    expect(offenders).toEqual([]);
  });

  it('REQ-073 (D-2662): every allow-listed file has exactly its listed placeholders, so the list cannot go stale', () => {
    const wrong = Object.entries(ALLOWED)
      .filter(([f, { count }]) => occurrences(f) !== count)
      .map(([f]) => f);
    expect(wrong).toEqual([]);
  });
});
