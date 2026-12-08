import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = new URL('../../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (v, k) => (typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined),
    value,
  );
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const pkg: unknown = JSON.parse(read('package.json'));

describe('supply-chain baseline', () => {
  it('REQ-090: installs pin exact versions from the committed lockfile', () => {
    expect(read('.npmrc').split('\n')).toContain('save-exact=true');
    expect(read('pnpm-lock.yaml').length).toBeGreaterThan(0);
    for (const wf of ['ci.yml', 'nightly-drills.yml']) {
      const text = read(`.github/workflows/${wf}`);
      const installs = text.match(/pnpm install[^\n]*/g) ?? [];
      expect(installs.length, wf).toBeGreaterThan(0);
      for (const line of installs) expect(line, wf).toContain('--frozen-lockfile');
    }
  });

  it('REQ-090: CI fails on a high production audit finding', () => {
    expect(field(pkg, 'scripts', 'audit:prod')).toBe('pnpm audit --prod --audit-level high');
    expect(read('.github/workflows/ci.yml')).toMatch(/^\s+- run: pnpm audit:prod$/m);
  });

  it('REQ-090: only listed packages run install scripts', () => {
    expect(field(pkg, 'pnpm', 'onlyBuiltDependencies')).toEqual(['esbuild']);
  });

  it('REQ-090: Dependabot opens one grouped monthly PR per ecosystem and never auto-merges', () => {
    const config: unknown = parse(read('.github/dependabot.yml'));
    expect(field(config, 'version')).toBe(2);
    const updates = list(field(config, 'updates'));
    expect(updates.map((u) => field(u, 'package-ecosystem')).sort()).toEqual([
      'github-actions',
      'npm',
    ]);
    for (const u of updates) {
      expect(field(u, 'directory')).toBe('/');
      expect(field(u, 'schedule', 'interval')).toBe('monthly');
      expect(field(u, 'open-pull-requests-limit')).toBe(2);
      expect(field(u, 'cooldown', 'default-days')).toBe(7);
      const groups = field(u, 'groups');
      const patterns = Object.values(typeof groups === 'object' && groups !== null ? groups : {});
      expect(patterns.map((g) => field(g, 'patterns'))).toEqual([['*']]);
    }
    // Auto-merge would let an update skip review and the merge gate.
    for (const wf of ['ci.yml', 'nightly-drills.yml', 'pack-verification.yml'])
      expect(read(`.github/workflows/${wf}`)).not.toMatch(/auto-?merge|dependabot/i);
  });

  it('D-1709: Dependabot holds TypeScript majors until typescript-eslint can load them', () => {
    const config: unknown = parse(read('.github/dependabot.yml'));
    const npm = list(field(config, 'updates')).find((u) => field(u, 'package-ecosystem') === 'npm');
    expect(field(npm, 'ignore')).toEqual([
      { 'dependency-name': 'typescript', 'update-types': ['version-update:semver-major'] },
    ]);
    // Minors and patches still come through; only the major that breaks lint waits.
    const tsVersion = String(field(pkg, 'devDependencies', 'typescript'));
    expect(tsVersion).toMatch(/^6\./);
  });
});
