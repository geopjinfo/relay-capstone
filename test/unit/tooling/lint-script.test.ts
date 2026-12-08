import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repo = new URL('../../../', import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, repo), 'utf8');

describe('lint in one ESLint process per workspace (D-1708)', () => {
  const script = text('scripts/lint.sh');

  it('D-1708: pnpm lint runs the split script, which ci.yml and ci:local both call', () => {
    const pkg: unknown = JSON.parse(text('package.json'));
    const scripts: unknown =
      typeof pkg === 'object' && pkg !== null ? Reflect.get(pkg, 'scripts') : undefined;
    const lint: unknown =
      typeof scripts === 'object' && scripts !== null ? Reflect.get(scripts, 'lint') : undefined;
    expect(lint).toBe('bash scripts/lint.sh');
    expect(text('.github/workflows/ci.yml')).toMatch(/- run: pnpm lint\n/);
    expect(text('scripts/ci-local.sh')).toMatch(/for s in lint /);
  });

  it('D-1708: every workspace and every folder the single run covered is still linted', () => {
    expect(script).toContain('for dir in apps/*/ packages/*/; do targets+=("${dir%/}"); done');
    expect(script).toContain('targets+=(test scripts examples "*.{js,ts}")');
    expect(script).toMatch(/--no-error-on-unmatched-pattern --max-warnings 0 "\$1"/);
    expect(script).toMatch(/^set -euo pipefail$/m);
  });

  it('D-1708: comment-check and prettier still run once over the same paths', () => {
    expect(script).toContain('node scripts/comment-check.mjs');
    expect(script).toContain(
      'prettier --check apps packages test scripts examples .github "*.{js,ts,json,yaml}"',
    );
  });

  it('REQ-484: the nightly gate checks out full history for the published-proof test', () => {
    const wf: unknown = parse(text('.github/workflows/nightly-drills.yml'));
    const steps: unknown =
      typeof wf === 'object' && wf !== null
        ? Reflect.get(Reflect.get(Reflect.get(wf, 'jobs') ?? {}, 'gate') ?? {}, 'steps')
        : undefined;
    const list: unknown[] = Array.isArray(steps) ? steps : [];
    const checkout: unknown = list.find(
      (s) =>
        typeof s === 'object' &&
        s !== null &&
        String(Reflect.get(s, 'uses')).startsWith('actions/checkout@'),
    );
    const withBlock: unknown =
      typeof checkout === 'object' && checkout !== null ? Reflect.get(checkout, 'with') : undefined;
    expect(
      typeof withBlock === 'object' && withBlock !== null
        ? Reflect.get(withBlock, 'fetch-depth')
        : undefined,
    ).toBe(0);
  });
});
