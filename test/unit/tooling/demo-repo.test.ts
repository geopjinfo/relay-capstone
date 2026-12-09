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
} from '../../../scripts/demo-repo-plan.mjs';

interface DemoNode {
  readonly id: string;
  readonly params?: Readonly<Record<string, unknown>>;
}
interface DemoDefinition {
  readonly description: string;
  readonly nodes: readonly DemoNode[];
}

// REQ-505, REQ-506: the demo repository's layout, built from examples/ with no network.

const SCRIPT = new URL('../../../scripts/demo-repo.mjs', import.meta.url).pathname;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
// A commit on origin/main, as init requires: the demo repository's Actions resolve it on GitHub.
// A clone without origin/main (a fresh worktree, a CI checkout of one ref) can't run init, so
// those cases skip and say why, and the pure ones pin HEAD instead (D-1922).
const ON_MAIN = (() => {
  try {
    git('.', 'rev-parse', '--verify', '--quiet', 'origin/main^{commit}');
    return true;
  } catch {
    return false;
  }
})();
if (!ON_MAIN)
  console.warn(
    'demo-repo: no origin/main in this clone, so the init cases skip; run git fetch origin main',
  );
const SHA = ON_MAIN ? git('.', 'merge-base', 'HEAD', 'origin/main') : git('.', 'rev-parse', 'HEAD');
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
const isDefinition = (v: unknown): v is DemoDefinition =>
  typeof v === 'object' &&
  v !== null &&
  'description' in v &&
  typeof v.description === 'string' &&
  'nodes' in v &&
  Array.isArray(v.nodes);
const templateText = readFileSync(
  new URL('../../../examples/demo-repo/relay/workflows/wf_demo_expense.json', import.meta.url),
  'utf8',
);
const parsed: unknown = JSON.parse(templateText);
if (!isDefinition(parsed)) throw new Error('examples/demo-repo workflow is not a definition');
const template = parsed;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('demo repository', () => {
  it('REQ-505: pins every example Action to one full commit and refuses anything shorter', () => {
    const pinned = pinActions('# Replace <sha> with a commit.\nname: x\nuses: o/r/a@<sha>\n', SHA);
    expect(pinned).toBe(`# Pinned to Relay commit ${SHA}.\nname: x\nuses: o/r/a@${SHA}\n`);
    expect(() => pinActions('uses: x@<sha>', 'v2.0.0')).toThrow(/full 40-character commit/);
    expect(() => pinActions('uses: x@<sha>', 'abc1234')).toThrow(/full 40-character commit/);
    expect(() => pinActions('uses: x@main', SHA)).toThrow(/no @<sha>/);
    expect(relayConfig('https://github.com/acme/flows')).toBe(
      '{\n  "repository": "https://github.com/acme/flows"\n}\n',
    );
    expect(() => relayConfig('http://github.com/acme/flows')).toThrow(/--repository/);
    expect(() => relayConfig('https://github.com/acme/flows/../x')).toThrow(/--repository/);
    expect(() => relayConfig('https://github.com/acme/..')).toThrow(/--repository/);
    expect(() => relayConfig('https://github.com/-acme/flows')).toThrow(/--repository/);
  });

  it("D-1922: pinning keeps the example's comment and drops only the sentence about <sha>", () => {
    const deploy = pinActions(
      '# Deploys the workflows a merge changed (REQ-506). Copy into .github/workflows/ and replace\n# <sha> with the full commit of the Relay release you use.\nname: d\nuses: o/r/a@<sha>\n',
      SHA,
    );
    expect(deploy).toBe(
      `# Pinned to Relay commit ${SHA}.\n# Deploys the workflows a merge changed (REQ-506).\nname: d\nuses: o/r/a@${SHA}\n`,
    );
    const preview = readFileSync(
      new URL('../../../examples/github-actions/relay-preview.yml', import.meta.url),
      'utf8',
    );
    const pinned = pinActions(preview, SHA);
    const comment = pinned.split('\n').filter((l) => l.startsWith('#'));
    expect(comment.join(' ')).toContain('with a read-only token and no secrets');
    expect(comment.join(' ')).not.toMatch(/<sha>|Replace/);
    expect(comment.every((l) => l.length <= 100)).toBe(true);
  });

  it('REQ-505: the pull request raises only the approval limit, in the condition and the words', () => {
    const after = raiseLimit(templateText);
    const node = (d: DemoDefinition, id: string) => d.nodes.find((n) => n.id === id);
    const parsedAfter: unknown = JSON.parse(after);
    if (!isDefinition(parsedAfter)) throw new Error('raiseLimit broke the definition');
    expect(node(parsedAfter, 'is_large')?.params?.right).toBe('250');
    expect(node(template, 'is_large')?.params?.right).toBe('100');
    expect(parsedAfter.description).toContain('over $250');
    // Two lines change, so the pull request's diff is the edit and nothing else.
    const changed = after.split('\n').filter((l, i) => l !== templateText.split('\n')[i]);
    expect(changed).toHaveLength(2);
    expect(() => raiseLimit(after)).toThrow(/expected "right": "100" once/);
    expect(MEDIUM_CASE.trigger.body.amount_usd).toBeGreaterThan(100);
    expect(MEDIUM_CASE.trigger.body.amount_usd).toBeLessThanOrEqual(250);
  });

  it.skipIf(!ON_MAIN)(
    'REQ-506: init lays out relay/ and the three pinned workflows on main, and change adds the pull request commit',
    () => {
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
        expect(yaml.startsWith(`# Pinned to Relay commit ${SHA}.\n`)).toBe(true);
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
    },
  );

  it.skipIf(!ON_MAIN)(
    'REQ-506: init refuses a folder that already holds files, and a commit not on main',
    () => {
      const out = scratch();
      script(
        'init',
        '--out',
        join(out, 'a'),
        '--sha',
        SHA,
        '--repository',
        'https://github.com/a/b',
      );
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
      expect(() =>
        script(
          'init',
          '--out',
          join(out, 'b'),
          '--sha',
          'f'.repeat(40),
          '--repository',
          'https://github.com/a/b',
        ),
      ).toThrow(/not a commit on origin\/main/);
    },
  );
});
