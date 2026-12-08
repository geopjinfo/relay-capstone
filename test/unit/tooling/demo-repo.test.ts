import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHANGE_BRANCH,
  MEDIUM_CASE,
  pinActions,
  raiseLimit,
  relayConfig,
  type DemoDefinition,
} from '../../../scripts/demo-repo-plan.mjs';

// REQ-505, REQ-506: the demo repository's layout, built from examples/ with no network.

const SCRIPT = new URL('../../../scripts/demo-repo.mjs', import.meta.url).pathname;
const SHA = 'a'.repeat(40);
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'demo-repo-'));
  dirs.push(d);
  return d;
};
const script = (...args: string[]) =>
  execFileSync('node', [SCRIPT, ...args], { env: ENV, encoding: 'utf8', stdio: 'pipe' });
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const isDefinition = (v: unknown): v is DemoDefinition =>
  typeof v === 'object' &&
  v !== null &&
  'description' in v &&
  typeof v.description === 'string' &&
  'nodes' in v &&
  Array.isArray(v.nodes);
const parsed: unknown = JSON.parse(
  readFileSync(
    new URL('../../../examples/demo-repo/relay/workflows/wf_demo_expense.json', import.meta.url),
    'utf8',
  ),
);
if (!isDefinition(parsed)) throw new Error('examples/demo-repo workflow is not a definition');
const template = parsed;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('demo repository', () => {
  it('REQ-505: pins every example Action to one full commit and refuses anything shorter', () => {
    expect(pinActions('uses: o/r/.github/actions/x@<sha>\n', SHA)).toBe(
      `uses: o/r/.github/actions/x@${SHA}\n`,
    );
    expect(() => pinActions('uses: x@<sha>', 'v2.0.0')).toThrow(/full 40-character commit/);
    expect(() => pinActions('uses: x@<sha>', 'abc1234')).toThrow(/full 40-character commit/);
    expect(() => pinActions('uses: x@main', SHA)).toThrow(/no @<sha>/);
    expect(relayConfig('https://github.com/acme/flows')).toBe(
      '{\n  "repository": "https://github.com/acme/flows"\n}\n',
    );
    expect(() => relayConfig('http://github.com/acme/flows')).toThrow(/--repository/);
    expect(() => relayConfig('https://github.com/acme/flows/../x')).toThrow(/--repository/);
  });

  it('REQ-505: the pull request raises only the approval limit, in the condition and the words', () => {
    const before = template;
    const after = raiseLimit(before);
    const node = (d: DemoDefinition, id: string) => d.nodes.find((n) => n.id === id);
    expect(node(after, 'is_large')?.params?.right).toBe('250');
    expect(node(before, 'is_large')?.params?.right).toBe('100');
    expect(after.description).toContain('over $250');
    expect(after.nodes.filter((n) => n.id !== 'is_large')).toEqual(
      before.nodes.filter((n) => n.id !== 'is_large'),
    );
    expect(MEDIUM_CASE.trigger.body.amount_usd).toBeGreaterThan(100);
    expect(MEDIUM_CASE.trigger.body.amount_usd).toBeLessThanOrEqual(250);
  });

  it('REQ-506: init lays out relay/ and the three pinned workflows on main, and change adds the pull request commit', () => {
    const out = join(scratch(), 'flows');
    script('init', '--out', out, '--sha', SHA, '--repository', 'https://github.com/acme/flows');
    expect(git(out, 'branch', '--show-current')).toBe('main');
    expect(git(out, 'ls-files').split('\n').sort()).toEqual([
      '.github/workflows/relay-deploy.yml',
      '.github/workflows/relay-preview-comment.yml',
      '.github/workflows/relay-preview.yml',
      'README.md',
      'relay/relay.config.json',
      'relay/tests/wf_demo_expense/large.json',
      'relay/tests/wf_demo_expense/small.json',
      'relay/workflows/wf_demo_expense.json',
    ]);
    for (const f of readdirSync(join(out, '.github/workflows'))) {
      const yaml = readFileSync(join(out, '.github/workflows', f), 'utf8');
      expect(yaml).not.toContain('<sha>');
      expect(yaml).toContain(`/.github/actions/relay-preview@${SHA}`);
    }
    expect(JSON.parse(readFileSync(join(out, 'relay/relay.config.json'), 'utf8'))).toEqual({
      repository: 'https://github.com/acme/flows',
    });

    script('change', '--dir', out);
    expect(git(out, 'branch', '--show-current')).toBe(CHANGE_BRANCH);
    expect(git(out, 'diff', '--name-only', 'main', 'HEAD').split('\n')).toEqual([
      'relay/tests/wf_demo_expense/medium.json',
      'relay/workflows/wf_demo_expense.json',
    ]);
  });

  it('REQ-506: init refuses a folder that already holds files', () => {
    const out = scratch();
    script('init', '--out', join(out, 'a'), '--sha', SHA, '--repository', 'https://github.com/a/b');
    expect(() =>
      script(
        'init',
        '--out',
        join(out, 'a'),
        '--sha',
        SHA,
        '--repository',
        'https://github.com/a/b',
      ),
    ).toThrow(/is not empty/);
  });
});
