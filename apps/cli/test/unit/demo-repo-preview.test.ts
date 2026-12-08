import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { run } from '../support/fake-api.js';

// REQ-505: the demo repository's pull request (examples/demo-repo, scripts/demo-repo.mjs change)
// previews clean: the edit is valid and every test case, old and new, passes.

const TEMPLATE = new URL('../../../../examples/demo-repo/relay', import.meta.url).pathname;
const W = 'relay/workflows/wf_demo_expense.json';
const noServer = (): Promise<Response> => Promise.reject(new Error('relay preview called the api'));
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args],
    { encoding: 'utf8' },
  ).trim();
const roots: string[] = [];

afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('demo repository preview', () => {
  it('REQ-505: the demo pull request previews valid, with its three test cases passing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relay-demo-repo-'));
    roots.push(root);
    git(root, 'init', '-q', '-b', 'main');
    cpSync(TEMPLATE, join(root, 'relay'), { recursive: true });
    git(root, 'add', 'relay');
    git(root, 'commit', '-q', '-m', 'Base');
    const base = git(root, 'rev-parse', 'HEAD');

    // The same edit as scripts/demo-repo.mjs change; tooling/demo-repo.test.ts pins that one.
    const text = readFileSync(join(root, W), 'utf8');
    writeFileSync(
      join(root, W),
      text.replace('"right": "100"', '"right": "250"').replace('over $100', 'over $250'),
    );
    writeFileSync(
      join(root, 'relay/tests/wf_demo_expense/medium.json'),
      JSON.stringify({
        trigger: {
          body: { amount_usd: 200, employee_email: 'sam@example.com', description: 'ticket' },
        },
        expect: { status: 'succeeded', path: ['is_large', 'auto_ok'], sends: ['auto_ok'] },
      }),
    );
    const out = join(root, 'preview.md');
    const res = await run(['preview', '--base', base, '--out', out], noServer, { cwd: root });
    expect(res.out).toEqual([
      `"${W}" changed valid: "large.json" passed, "medium.json" passed, "small.json" passed`,
    ]);
    expect(res.code).toBe(EXIT.ok);
    const md = readFileSync(out, 'utf8');
    expect(md).toContain('~ nodes.is_large.params.right: "100" -> "250"');
  });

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
