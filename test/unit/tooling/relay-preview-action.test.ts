import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repo = new URL('../../../', import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, repo), 'utf8');
const yamlOf = (path: string): unknown => parse(text(path));

const ACTION = '.github/actions/relay-preview/action.yml';
const PREVIEW = 'examples/github-actions/relay-preview.yml';
const COMMENT = 'examples/github-actions/relay-preview-comment.yml';
const DEPLOY = 'examples/github-actions/relay-deploy.yml';

const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (v, k) => (typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined),
    value,
  );
const keysOf = (v: unknown): string[] =>
  typeof v === 'object' && v !== null ? Object.keys(v) : [];
const steps = (job: unknown): unknown[] => {
  const s = field(job, 'steps');
  return Array.isArray(s) ? s : [];
};
const uses = (file: string): string[] =>
  [...text(file).matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1] ?? '');

describe('relay-preview Action (REQ-505)', () => {
  it('REQ-505: the preview runs on pull_request with a read-only token and no secret, and keeps the report as an artifact', () => {
    const wf = yamlOf(PREVIEW);
    expect(keysOf(field(wf, 'on'))).toEqual(['pull_request']);
    expect(field(wf, 'permissions')).toEqual({ contents: 'read' });
    expect(text(PREVIEW)).not.toMatch(/pull_request_target|secrets\.|write/);
    const job = field(wf, 'jobs', 'preview');
    const checkout = steps(job).find((s) =>
      String(field(s, 'uses')).startsWith('actions/checkout@'),
    );
    expect(field(checkout, 'with', 'persist-credentials')).toBe(false);
    expect(field(checkout, 'with', 'fetch-depth')).toBe(0);
    const upload = steps(job).find((s) =>
      String(field(s, 'uses')).startsWith('actions/upload-artifact@'),
    );
    expect(field(upload, 'if')).toBe('always()');
  });

  it('REQ-505: the comment job holds the write token, never checks out the pull request, and binds to the run that made the report', () => {
    const wf = yamlOf(COMMENT);
    expect(keysOf(field(wf, 'on'))).toEqual(['workflow_run']);
    expect(field(wf, 'permissions')).toEqual({ actions: 'read', 'pull-requests': 'write' });
    const job = field(wf, 'jobs', 'comment');
    expect(field(job, 'if')).toBe("github.event.workflow_run.event == 'pull_request'");
    const used = steps(job).map((s) => String(field(s, 'uses')));
    expect(used.some((u) => u.startsWith('actions/checkout@'))).toBe(false);
    const download = steps(job).find((s) =>
      String(field(s, 'uses')).startsWith('actions/download-artifact@'),
    );
    expect(field(download, 'with', 'run-id')).toBe('${{ github.event.workflow_run.id }}');
    expect(text(COMMENT)).not.toContain('secrets.');
  });

  it('REQ-505: every action is pinned by commit, and the docs pin this one by commit too', () => {
    for (const file of [ACTION, PREVIEW, COMMENT, DEPLOY]) {
      for (const u of uses(file)) {
        if (u.startsWith('geopjinfo/relay-capstone/')) expect(u, file).toMatch(/@<sha>$/);
        else expect(u, file).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });

  it('REQ-505: the Action builds the CLI from its own commit and passes the event values through env, never inline', () => {
    const action = yamlOf(ACTION);
    const all = steps(field(action, 'runs'));
    const build = all.find((s) => field(s, 'name') === 'Build the relay CLI');
    expect(field(build, 'working-directory')).toBe('${{ github.action_path }}/../../..');
    // Corepack runs this commit's packageManager pin, whatever pnpm the caller set up.
    expect(String(field(build, 'run'))).toContain('corepack pnpm install --frozen-lockfile');
    expect(uses(ACTION).some((u) => u.startsWith('pnpm/action-setup@'))).toBe(false);
    for (const s of all) {
      const run = field(s, 'run');
      // An expression inside `run` is pasted into the script, so a branch name could inject code.
      if (typeof run === 'string') expect(run, String(field(s, 'name'))).not.toContain('${{');
    }
    const comment = all.find((s) => field(s, 'name') === 'Post the preview comment');
    expect(field(comment, 'env', 'HEAD_SHA')).toBe('${{ github.event.workflow_run.head_sha }}');
    expect(String(field(comment, 'run'))).toContain(
      '--head-sha "$HEAD_SHA" --head "$HEAD_OWNER:$HEAD_BRANCH"',
    );
    expect(String(field(comment, 'run'))).toContain('if [ -z "$HEAD_OWNER" ]');
  });
});

describe('relay-deploy example (REQ-506)', () => {
  it('REQ-506: deploys only on a push to the default branch, one run at a time, with the key from a secret', () => {
    const wf = yamlOf(DEPLOY);
    expect(keysOf(field(wf, 'on'))).toEqual(['push']);
    expect(field(wf, 'on', 'push', 'branches')).toEqual(['main']);
    expect(field(wf, 'concurrency', 'cancel-in-progress')).toBe(false);
    expect(field(wf, 'permissions')).toEqual({ contents: 'read', 'pull-requests': 'read' });
    const job = field(wf, 'jobs', 'deploy');
    const action = steps(job).find((s) => String(field(s, 'uses')).includes('relay-preview@'));
    expect(field(action, 'with', 'mode')).toBe('deploy');
    expect(field(action, 'with', 'relay-api-key')).toBe('${{ secrets.RELAY_API_KEY }}');
    // Empty base: each file against the commit Relay last deployed it from.
    expect(field(action, 'with', 'base')).toBe('');
    const checkout = steps(job).find((s) =>
      String(field(s, 'uses')).startsWith('actions/checkout@'),
    );
    expect(field(checkout, 'with', 'persist-credentials')).toBe(false);
    expect(text(DEPLOY)).not.toContain('pull_request_target');
  });

  it('REQ-506: deploy mode passes the key and event values through env and finds the merged pull request', () => {
    const all = steps(field(yamlOf(ACTION), 'runs'));
    const step = all.find((s) => field(s, 'name') === 'Deploy the merged workflow changes');
    expect(field(step, 'if')).toBe("inputs.mode == 'deploy'");
    expect(field(step, 'env', 'RELAY_TOKEN')).toBe('${{ inputs.relay-api-key }}');
    const run = String(field(step, 'run'));
    expect(run).not.toContain('${{');
    expect(run).toContain('deploy-changed "${range[@]}" --ref "$REF"');
    expect(run).toContain('--find-pull-request');
    expect(run).toContain('https://*) ;;');
  });
});
