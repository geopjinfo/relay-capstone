import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { run } from '../support/fake-api.js';

// REQ-505: the demo repository's pull request, made by scripts/demo-repo.mjs, previews clean:
// the edit is valid and every test case, old and new, passes.

const TEMPLATE = new URL('../../../../examples/demo-repo/relay', import.meta.url).pathname;
const SCRIPT = new URL('../../../../scripts/demo-repo.mjs', import.meta.url).pathname;
const W = 'relay/workflows/wf_demo_expense.json';
const noServer = (): Promise<Response> => Promise.reject(new Error('relay preview called the api'));
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args],
    { encoding: 'utf8' },
  ).trim();
const roots: string[] = [];

const ON_MAIN = (() => {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', 'origin/main^{commit}'], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
})();
if (!ON_MAIN)
  console.warn(
    'demo-repo preview: no origin/main in this clone, so it skips; run git fetch origin main',
  );

afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('demo repository preview', () => {
  // init pins a commit on origin/main; a clone without that ref skips and says why (D-1922).
  it.skipIf(!ON_MAIN)(
    'REQ-505: the demo pull request previews valid, with its three test cases passing',
    async () => {
      const root = join(mkdtempSync(join(tmpdir(), 'relay-demo-repo-')), 'flows');
      roots.push(join(root, '..'));
      const sha = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], {
        encoding: 'utf8',
      }).trim();
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      };
      // The repository and its pull request commit exactly as scripts/demo-repo.mjs makes them.
      const script = (...args: string[]) =>
        execFileSync('node', [SCRIPT, ...args], { env, encoding: 'utf8', stdio: 'pipe' });
      script('init', '--out', root, '--sha', sha, '--repository', 'https://github.com/acme/flows');
      script('change', '--dir', root);
      const out = join(root, '..', 'preview.md');
      const res = await run(['preview', '--base', 'main', '--out', out], noServer, { cwd: root });
      expect(res.out).toEqual([
        `"${W}" changed valid: "large.json" passed, "medium.json" passed, "small.json" passed`,
      ]);
      expect(res.code).toBe(EXIT.ok);
      const md = readFileSync(out, 'utf8');
      expect(md).toContain('~ nodes.is_large.params.right: "100" -> "250"');
    },
  );

  it('REQ-505: the template on main previews valid with its own cases passing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relay-demo-repo-'));
    roots.push(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'Empty');
    const base = git(root, 'rev-parse', 'HEAD');
    cpSync(TEMPLATE, join(root, 'relay'), { recursive: true });
    const res = await run(['preview', '--base', base, '--out', join(root, 'p.md')], noServer, {
      cwd: root,
    });
    expect(res.out).toEqual([`"${W}" added valid: "large.json" passed, "small.json" passed`]);
    expect(res.code).toBe(EXIT.ok);
  });
});
