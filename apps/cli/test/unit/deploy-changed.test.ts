import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { fakeApi, run, testConfig, type Call } from '../support/fake-api.js';

const definition = (id: string, message: string) => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#c', message } }],
});
const workflow = (id: string, status: string) => ({
  id,
  name: id,
  description: null,
  status,
  trigger_type: 'manual',
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:00.000Z',
  published_at: status === 'published' ? '2026-12-08T00:00:00.000Z' : null,
  definition: definition(id, 'x'),
});
const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

const IDS = ['wf_a', 'wf_b', 'wf_c'];
const PR = 'https://github.com/acme/flows/pull/42';

/** Every workflow is new to the server, so each deploy creates, publishes and links it. */
function server(extra: Record<string, (call: Call) => Response> = {}) {
  const routes: Record<string, (call: Call) => Response> = {
    'POST /workflows/validate': json({ valid: true, errors: [], warnings: [], lint: [] }),
  };
  for (const id of IDS) {
    routes[`GET /workflows/${id}`] = json({ error: { code: 'not_found', message: 'no' } }, 404);
    routes[`POST /workflows/${id}/publish`] = json({ ...workflow(id, 'published'), warnings: [] });
    routes[`PUT /workflows/${id}/git-source`] = json({ git: null });
    routes[`GET /workflows/${id}/git-source`] = json({ git: null });
  }
  routes['POST /workflows'] = (call) => {
    const body: unknown = JSON.parse(call.body);
    const id = typeof body === 'object' && body !== null && 'id' in body ? String(body.id) : '';
    return Response.json(workflow(id, 'draft'), { status: 201 });
  };
  return fakeApi({ ...routes, ...extra });
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args],
    { encoding: 'utf8' },
  ).trim();

function write(root: string, id: string, message: string): void {
  writeFileSync(
    join(root, 'relay', 'workflows', `${id}.json`),
    JSON.stringify(definition(id, message)),
  );
}

/** main holds wf_a and wf_b; returns the root and that first commit. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'relay-506-'));
  git(root, 'init', '-q', '-b', 'main');
  mkdirSync(join(root, 'relay', 'workflows', 'nested'), { recursive: true });
  writeFileSync(
    join(root, 'relay', 'relay.config.json'),
    JSON.stringify({ repository: 'https://github.com/acme/flows' }),
  );
  write(root, 'wf_a', 'a');
  write(root, 'wf_b', 'b');
  git(root, 'add', 'relay');
  git(root, 'commit', '-q', '-m', 'Base');
  return { root, base: git(root, 'rev-parse', 'HEAD') };
}

/** A merge that changes wf_a, deletes wf_b, adds wf_c and a nested file; returns its commit. */
function merge(root: string): string {
  write(root, 'wf_a', 'a2');
  rmSync(join(root, 'relay', 'workflows', 'wf_b.json'));
  write(root, 'wf_c', 'c');
  writeFileSync(join(root, 'relay', 'workflows', 'nested', 'x.json'), '{}');
  git(root, 'add', '-A', 'relay');
  git(root, 'commit', '-q', '-m', 'Merge pull request #42');
  return git(root, 'rev-parse', 'HEAD');
}

const writes = (calls: readonly Call[]) =>
  calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');

const github = { token: 'ghs_x', repository: 'acme/flows', apiUrl: 'https://github.test' };

describe('relay deploy-changed', () => {
  it('REQ-506: deploys each workflow the push added or changed, lists a deleted one, and skips nested files', async () => {
    const { root, base } = repo();
    const head = merge(root);
    const api = server();
    const res = await run(['deploy-changed', '--base', base, '--pull-request', PR], api.fetch, {
      cwd: root,
    });
    expect(res.err).toEqual([]);
    expect(res.code).toBe(EXIT.ok);
    const sent = writes(api.calls);
    expect(sent.filter((c) => c.path.endsWith('/publish')).map((c) => c.path)).toEqual([
      '/workflows/wf_a/publish',
      '/workflows/wf_c/publish',
    ]);
    for (const c of sent) {
      expect(c.headers.get('relay-git-commit')).toBe(head);
      expect(c.headers.get('relay-git-pull-request')).toBe(PR);
    }
    expect(res.out.join('\n')).toContain('"relay/workflows/wf_b.json" was deleted');
    expect(api.calls.some((c) => c.path.includes('wf_b'))).toBe(false);
  });

  it('REQ-506: --all deploys every top-level file, as a first push does', async () => {
    const { root } = repo();
    for (const args of [['--all'], ['--base', '0'.repeat(40)]]) {
      const api = server();
      const res = await run(['deploy-changed', ...args], api.fetch, { cwd: root });
      expect(res.code).toBe(EXIT.ok);
      expect(
        writes(api.calls)
          .filter((c) => c.path.endsWith('/publish'))
          .map((c) => c.path),
      ).toEqual(['/workflows/wf_a/publish', '/workflows/wf_b/publish']);
    }
  });

  it('REQ-506: with no base, each file is judged against the commit Relay last deployed it from', async () => {
    const { root, base } = repo();
    write(root, 'wf_a', 'a2');
    git(root, 'add', 'relay');
    git(root, 'commit', '-q', '-m', 'Change wf_a');
    const linkAt = (id: string, commit: string) =>
      json({
        git: {
          workflow_id: id,
          repository: 'https://github.com/acme/flows',
          path: `relay/workflows/${id}.json`,
          ref: 'main',
          commit,
          file_url: null,
          updated_by: 'key_x',
          updated_at: '2026-12-08T00:00:00.000Z',
        },
      });
    // wf_b serves whatever it serves (maybe a rollback); its file hasn't changed since base.
    const api = server({
      'GET /workflows/wf_a/git-source': linkAt('wf_a', base),
      'GET /workflows/wf_b/git-source': linkAt('wf_b', base),
    });
    const res = await run(['deploy-changed'], api.fetch, { cwd: root });
    expect(res.err).toEqual([]);
    expect(res.code).toBe(EXIT.ok);
    expect(
      writes(api.calls)
        .filter((c) => c.path.endsWith('/publish'))
        .map((c) => c.path),
    ).toEqual(['/workflows/wf_a/publish']);
    expect(api.calls.some((c) => c.path.startsWith('/workflows/wf_b') && c.method !== 'GET')).toBe(
      false,
    );
    expect(res.out).toContain(
      `skipped "relay/workflows/wf_b.json": unchanged since ${base.slice(0, 12)}`,
    );
  });

  it('REQ-506: re-running an older push, detached with --ref, never overwrites what a newer one deployed', async () => {
    const { root, base } = repo();
    write(root, 'wf_a', 'a2');
    git(root, 'add', 'relay');
    git(root, 'commit', '-q', '-m', 'Newer');
    const newer = git(root, 'rev-parse', 'HEAD');
    git(root, 'checkout', '-q', '--detach', base);
    const link = {
      git: {
        workflow_id: 'wf_a',
        repository: 'https://github.com/acme/flows',
        path: 'relay/workflows/wf_a.json',
        ref: 'main',
        commit: newer,
        file_url: null,
        updated_by: 'key_x',
        updated_at: '2026-12-08T00:00:00.000Z',
      },
    };
    const api = server({
      'GET /workflows/wf_a/git-source': json(link),
      'GET /workflows/wf_b/git-source': json({
        git: { ...link.git, workflow_id: 'wf_b', path: 'relay/workflows/wf_b.json', commit: base },
      }),
    });
    const res = await run(['deploy-changed', '--ref', 'main'], api.fetch, { cwd: root });
    expect(res.code).toBe(EXIT.ok);
    expect(writes(api.calls)).toEqual([]);
    expect(res.out.join('\n')).toContain('Relay already has it from');
    expect(res.out.join('\n')).toContain(`already deployed from ${base.slice(0, 12)}`);
  });

  it('REQ-506: with no base, a shallow clone is refused, a failed link read fails only that file, and a duplicate id is refused', async () => {
    const { root } = repo();
    const shallow = mkdtempSync(join(tmpdir(), 'relay-506-shallow-'));
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${root}`, shallow]);
    const refused = await run(['deploy-changed'], server().fetch, { cwd: shallow });
    expect(refused.code).toBe(EXIT.usage);
    expect(refused.err.join('\n')).toContain('shallow clone');

    const api = server({
      'GET /workflows/wf_b/git-source': json(
        { error: { code: 'internal_error', message: 'x' } },
        503,
      ),
    });
    const res = await run(['deploy-changed'], api.fetch, { cwd: root });
    expect(res.code).toBe(EXIT.failed);
    expect(api.calls.some((c) => c.path === '/workflows/wf_a/publish')).toBe(true);
    expect(api.calls.some((c) => c.path === '/workflows/wf_b/publish')).toBe(false);
    expect(res.err.join('\n')).toContain('answered 503');

    writeFileSync(
      join(root, 'relay', 'workflows', 'wf_z.json'),
      JSON.stringify(definition('wf_a', 'dup')),
    );
    git(root, 'add', 'relay');
    git(root, 'commit', '-q', '-m', 'Duplicate id');
    const dup = server();
    const twice = await run(['deploy-changed', '--all'], dup.fetch, { cwd: root });
    expect(twice.code).toBe(EXIT.failed);
    expect(twice.err.join('\n')).toContain('is also in "relay/workflows/wf_a.json"');
    expect(dup.calls.filter((c) => c.path === '/workflows/wf_a/publish')).toHaveLength(1);
  });

  it('REQ-506: --find-pull-request asks GitHub which merged pull request made the commit', async () => {
    const { root, base } = repo();
    const head = merge(root);
    const api = server({
      [`GET /repos/acme/flows/commits/${head}/pulls`]: json([
        {
          html_url: 'https://github.com/acme/flows/pull/7',
          merge_commit_sha: 'f'.repeat(40),
          merged_at: '2026-12-08T00:00:00Z',
        },
        { html_url: PR, merge_commit_sha: head, merged_at: '2026-12-08T00:00:00Z' },
      ]),
    });
    const res = await run(['deploy-changed', '--base', base, '--find-pull-request'], api.fetch, {
      cwd: root,
      config: { ...testConfig(), github },
    });
    expect(res.code).toBe(EXIT.ok);
    const lookup = api.calls.find((c) => c.path.startsWith('/repos/'));
    expect(lookup?.headers.get('authorization')).toBe('Bearer ghs_x');
    for (const c of writes(api.calls)) expect(c.headers.get('relay-git-pull-request')).toBe(PR);
  });

  it('REQ-506: a failed or unsafe pull request lookup costs the link, never the deploy', async () => {
    const { root, base } = repo();
    const head = merge(root);
    for (const answer of [
      json({}, 403),
      json([{ html_url: 'https://x.test/"><b>', merge_commit_sha: head, merged_at: 'now' }]),
      json([]),
    ]) {
      const api = server({ [`GET /repos/acme/flows/commits/${head}/pulls`]: answer });
      const res = await run(['deploy-changed', '--base', base, '--find-pull-request'], api.fetch, {
        cwd: root,
        config: { ...testConfig(), github },
      });
      expect(res.code).toBe(EXIT.ok);
      const sent = writes(api.calls);
      expect(sent.length).toBeGreaterThan(0);
      for (const c of sent) {
        expect(c.headers.get('relay-git-commit')).toBe(head);
        expect(c.headers.get('relay-git-pull-request')).toBeNull();
      }
    }
  });

  it('REQ-506: one failed deploy fails the run after every other file was tried', async () => {
    const { root, base } = repo();
    merge(root);
    const api = server({
      'POST /workflows/wf_a/publish': json(
        { error: { code: 'internal_error', message: 'boom' } },
        500,
      ),
    });
    const res = await run(['deploy-changed', '--base', base], api.fetch, { cwd: root });
    expect(res.code).toBe(EXIT.failed);
    expect(api.calls.some((c) => c.path === '/workflows/wf_c/publish')).toBe(true);
    expect(res.err.join('\n')).toContain('1 of 2 workflow files failed to deploy');
  });

  it('REQ-506: bad options are usage errors before anything is sent', async () => {
    const { root, base } = repo();
    for (const args of [
      ['--all', '--base', base],
      ['--all', '--pull-request', PR, '--find-pull-request'],
      ['--base', '--all'],
      ['--base', 'f'.repeat(40)],
      ['--all', '--pull-request', 'https://x.test/pull/1?x'],
      ['--all', '--find-pull-request'],
    ]) {
      const api = server();
      const res = await run(['deploy-changed', ...args], api.fetch, { cwd: root });
      expect(res.code, args.join(' ')).toBe(EXIT.usage);
      expect(api.calls).toEqual([]);
    }
    const outside = mkdtempSync(join(tmpdir(), 'relay-506-plain-'));
    const res = await run(['deploy-changed', '--all'], server().fetch, { cwd: outside });
    expect(res.code).toBe(EXIT.usage);
  });
});
