import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { fakeApi, run, type Call } from '../support/fake-api.js';

const definition = (message: string, id = 'wf_cli') => ({
  id,
  name: 'CLI',
  trigger: { type: 'webhook', secret: '[Redacted]' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#c', message } }],
});
const workflow = (status: string, id = 'wf_cli', def: unknown = definition('hi', id)) => ({
  id,
  name: 'CLI',
  description: null,
  status,
  trigger_type: 'webhook',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:00.000Z',
  published_at: status === 'published' ? '2026-12-07T00:00:00.000Z' : null,
  definition: def,
});
const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });
const LINK = {
  git: {
    workflow_id: 'wf_cli',
    repository: 'https://github.com/acme/flows',
    path: 'relay/workflows/wf_cli.json',
    ref: 'main',
    commit: 'a'.repeat(40),
    file_url: null,
    updated_by: 'key_x',
    updated_at: '2026-12-07T00:00:00.000Z',
  },
};

/** wf_cli serves version 2 with message "hi"; graded-style routes where `extra` says so. */
function server(extra: Record<string, (call: Call) => Response> = {}) {
  // No test case routes, as an api before REQ-337 or the graded profile answers.
  const noCases = json({ error: { code: 'not_found', message: 'Route not found' } }, 404);
  return fakeApi({
    'GET /workflows/wf_cli/test-cases': noCases,
    'GET /workflows/wf_draft/test-cases': noCases,
    'GET /workflows/wf_cli': json(workflow('published')),
    'GET /workflows/wf_cli/versions': json({
      workflow_id: 'wf_cli',
      published_version: 2,
      draft_changed: false,
      versions: [],
      next_before: null,
    }),
    'GET /workflows/wf_cli/versions/2': json({
      version: 2,
      created_at: '2026-12-07T00:00:00.000Z',
      serving: true,
      workflow_id: 'wf_cli',
      definition: definition('hi'),
    }),
    'POST /workflows/validate': json({ valid: true, errors: [], warnings: [], lint: [] }),
    'PUT /workflows/wf_cli': json(workflow('draft')),
    'POST /workflows/wf_cli/publish': json({ ...workflow('published'), warnings: [] }),
    'PUT /workflows/wf_cli/git-source': json(LINK),
    ...extra,
  });
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args],
    { encoding: 'utf8' },
  ).trim();

/** A repository with a relay config and wf_cli committed on main; returns the root and file. */
function repo(
  message = 'changed',
  config: unknown = { repository: 'https://github.com/acme/flows' },
) {
  const root = mkdtempSync(join(tmpdir(), 'relay-504-'));
  git(root, 'init', '-q', '-b', 'main');
  mkdirSync(join(root, 'relay', 'workflows'), { recursive: true });
  writeFileSync(join(root, 'relay', 'relay.config.json'), JSON.stringify(config));
  const file = join(root, 'relay', 'workflows', 'wf_cli.json');
  writeFileSync(file, JSON.stringify(definition(message)));
  git(root, 'add', 'relay/relay.config.json', 'relay/workflows/wf_cli.json');
  git(root, 'commit', '-q', '-m', 'Add wf_cli');
  return { root, file, commit: git(root, 'rev-parse', 'HEAD') };
}

const writes = (calls: readonly Call[]) =>
  calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');

describe('relay CLI and workflows kept in Git', () => {
  it('REQ-504: deploy of a committed file sends its commit on every write, then links the file', async () => {
    const { file, commit } = repo();
    const api = server();
    const { code, out } = await run(['deploy', file], api.fetch);
    expect(code).toBe(EXIT.ok);
    const sent = writes(api.calls);
    expect(sent.map((c) => `${c.method} ${c.path}`)).toEqual([
      'PUT /workflows/wf_cli',
      'POST /workflows/wf_cli/publish',
      'PUT /workflows/wf_cli/git-source',
    ]);
    for (const c of sent) expect(c.headers.get('relay-git-commit')).toBe(commit);
    expect(JSON.parse(sent[2]?.body ?? '')).toEqual({
      repository: 'https://github.com/acme/flows',
      path: 'relay/workflows/wf_cli.json',
      ref: 'main',
      commit,
    });
    expect(out.at(-1)).toBe(
      `linked wf_cli to relay/workflows/wf_cli.json at ${commit.slice(0, 12)} on main`,
    );
  });

  it('REQ-506: --pull-request sends the merged pull request beside the commit on every write', async () => {
    const { file, commit } = repo();
    const api = server();
    const pr = 'https://github.com/acme/flows/pull/42';
    const { code } = await run(['deploy', file, '--pull-request', pr], api.fetch);
    expect(code).toBe(EXIT.ok);
    const sent = writes(api.calls);
    expect(sent).toHaveLength(3);
    for (const c of sent) {
      expect(c.headers.get('relay-git-commit')).toBe(commit);
      expect(c.headers.get('relay-git-pull-request')).toBe(pr);
    }
  });

  it('REQ-506: --pull-request without a Git deploy, or with a link that is not plain https, is a usage error', async () => {
    const { file } = repo();
    for (const args of [
      ['--no-git', '--pull-request', 'https://github.com/acme/flows/pull/1'],
      ['--pull-request', 'http://github.com/acme/flows/pull/1'],
      ['--pull-request', 'https://u:t@github.com/acme/flows/pull/1'],
      ['--pull-request', 'https://github.com/acme/flows/pull/1?x'],
    ]) {
      const api = server();
      const res = await run(['deploy', file, ...args], api.fetch);
      expect(res.code, args.join(' ')).toBe(EXIT.usage);
      expect(api.calls).toHaveLength(0);
    }
  });

  it('REQ-504: an unchanged file still moves the link to the current commit', async () => {
    const { file } = repo('hi');
    const api = server();
    expect((await run(['deploy', file], api.fetch)).code).toBe(EXIT.ok);
    expect(writes(api.calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      'PUT /workflows/wf_cli/git-source',
    ]);
  });

  it("REQ-504: a file Git hasn't committed is refused before anything is written", async () => {
    const { file } = repo();
    writeFileSync(file, JSON.stringify(definition('not committed')));
    const api = server();
    const { code, err } = await run(['deploy', file], api.fetch);
    expect(code).toBe(EXIT.usage);
    expect(err[0]).toContain("has changes Git hasn't committed");
    expect(api.calls).toHaveLength(0);
  });

  it('REQ-504: --no-git deploys as before, with no commit and no link', async () => {
    const { file } = repo();
    writeFileSync(file, JSON.stringify(definition('local edit')));
    const api = server();
    expect((await run(['deploy', file, '--no-git'], api.fetch)).code).toBe(EXIT.ok);
    const sent = writes(api.calls);
    expect(sent.map((c) => c.path)).toEqual(['/workflows/wf_cli', '/workflows/wf_cli/publish']);
    for (const c of sent) expect(c.headers.get('relay-git-commit')).toBeNull();
  });

  it('REQ-504: a detached checkout needs --ref, and a server without links is told, not failed', async () => {
    const { root, file, commit } = repo();
    git(root, 'checkout', '-q', '--detach');
    const refused = await run(['deploy', file], server().fetch);
    expect(refused.code).toBe(EXIT.usage);
    expect(refused.err[0]).toContain('--ref');
    const api = server({
      'PUT /workflows/wf_cli/git-source': json({ error: { code: 'not_found', message: 'x' } }, 404),
    });
    const { code, out } = await run(['deploy', file, '--ref', 'release'], api.fetch);
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(writes(api.calls)[2]?.body ?? '')).toMatchObject({ ref: 'release', commit });
    expect(out.at(-1)).toContain("doesn't keep Git links");
  });

  it('REQ-504: --ref outside a configured repository and a bad config are usage errors', async () => {
    const loose = join(mkdtempSync(join(tmpdir(), 'relay-504-')), 'wf_cli.json');
    writeFileSync(loose, JSON.stringify(definition('x')));
    expect((await run(['deploy', loose, '--ref', 'main'], server().fetch)).code).toBe(EXIT.usage);
    const { file } = repo('x', { repository: 'https://token@github.com/acme/flows' });
    const bad = await run(['deploy', file], server().fetch);
    expect(bad.code).toBe(EXIT.usage);
    expect(bad.err[0]).toContain('relay.config.json');
  });

  it('REQ-504: a new workflow is created with the commit, and a failed publish restores with it', async () => {
    const { file, commit } = repo();
    const fresh = server({
      'GET /workflows/wf_cli': json({ error: { code: 'not_found', message: 'x' } }, 404),
      'POST /workflows': json(workflow('draft'), 201),
    });
    expect((await run(['deploy', file], fresh.fetch)).code).toBe(EXIT.ok);
    const created = writes(fresh.calls);
    expect(created.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /workflows',
      'POST /workflows/wf_cli/publish',
      'PUT /workflows/wf_cli/git-source',
    ]);
    for (const c of created) expect(c.headers.get('relay-git-commit')).toBe(commit);

    // After the update the workflow is a draft with nothing serving, so the deploy restores v2.
    let updated = false;
    const refused = server({
      'PUT /workflows/wf_cli': () => {
        updated = true;
        return Response.json(workflow('draft'));
      },
      'GET /workflows/wf_cli/versions': () =>
        Response.json({
          workflow_id: 'wf_cli',
          published_version: updated ? null : 2,
          draft_changed: updated,
          versions: [],
          next_before: null,
        }),
      'POST /workflows/wf_cli/publish': json(
        { error: { code: 'invalid_edge', message: 'x' } },
        422,
      ),
      'POST /workflows/wf_cli/versions/2/rollback': json({
        ...workflow('published'),
        warnings: [],
      }),
    });
    expect((await run(['deploy', file], refused.fetch)).code).toBe(EXIT.failed);
    const rollback = refused.calls.find((c) => c.path.endsWith('/rollback'));
    expect(rollback?.headers.get('relay-git-commit')).toBe(commit);
    expect(refused.calls.some((c) => c.path.endsWith('/git-source'))).toBe(false);
  });

  it('REQ-504: an untracked, ignored or symlinked file is refused before anything is written', async () => {
    const { root } = repo();
    const loose = join(root, 'relay', 'workflows', 'wf_new.json');
    writeFileSync(loose, JSON.stringify(definition('x', 'wf_new')));
    const api = server();
    const untracked = await run(['deploy', loose], api.fetch);
    expect(untracked.code).toBe(EXIT.usage);
    expect(untracked.err[0]).toContain("isn't tracked by Git");

    writeFileSync(join(root, '.gitignore'), 'relay/workflows/wf_new.json\n');
    expect((await run(['deploy', loose], api.fetch)).code).toBe(EXIT.usage);

    const link = join(root, 'relay', 'workflows', 'wf_link.json');
    symlinkSync(join(root, 'relay', 'workflows', 'wf_cli.json'), link);
    const linked = await run(['deploy', link], api.fetch);
    expect(linked.code).toBe(EXIT.usage);
    expect(linked.err[0]).toContain('symlink');
    expect(api.calls).toHaveLength(0);
  });

  it('REQ-504: a link the server refuses fails the deploy after it is reported deployed', async () => {
    const { file } = repo();
    const api = server({
      'PUT /workflows/wf_cli/git-source': json(
        { error: { code: 'internal_error', message: 'x' } },
        500,
      ),
    });
    const { code, out, err } = await run(['deploy', file], api.fetch);
    expect(code).toBe(EXIT.failed);
    expect(out.at(-1)).toBe('deployed wf_cli version 2');
    expect(err.join(' ')).toContain('internal_error');
  });

  it('REQ-504: a config with an unknown key or bad JSON, and --ref with --no-git, are usage errors', async () => {
    const extra = repo('x', { repository: 'https://github.com/acme/flows', branch: 'main' });
    expect((await run(['deploy', extra.file], server().fetch)).code).toBe(EXIT.usage);
    const broken = repo();
    writeFileSync(join(broken.root, 'relay', 'relay.config.json'), '{');
    const bad = await run(['deploy', broken.file, '--no-git'], server().fetch);
    expect(bad.code).toBe(EXIT.ok);
    const parsed = await run(['deploy', broken.file], server().fetch);
    expect(parsed.code).toBe(EXIT.usage);
    expect(parsed.err[0]).toContain('not valid JSON');
    expect(
      (await run(['deploy', broken.file, '--no-git', '--ref', 'main'], server().fetch)).code,
    ).toBe(EXIT.usage);
  });

  it('REQ-504: pull of one workflow writes into the configured folder too', async () => {
    const { root } = repo('hi', {
      repository: 'https://github.com/acme/flows',
      workflows: 'flows',
    });
    const { code, out } = await run(['pull', 'wf_cli'], server().fetch, { cwd: root });
    expect(code).toBe(EXIT.ok);
    expect(out[0]).toBe(`pulled wf_cli version 2 to ${join(root, 'flows', 'wf_cli.json')}`);
  });

  it('REQ-504: pull --all writes every serving workflow into the configured folder', async () => {
    const { root } = repo('hi', {
      repository: 'https://github.com/acme/flows',
      workflows: 'flows',
    });
    const api = server({
      'GET /workflows': (c) =>
        c.path.includes('cursor=p2')
          ? Response.json({ workflows: [workflow('draft', 'wf_draft')], next_cursor: null })
          : Response.json({
              workflows: [workflow('published'), workflow('published', 'odd id')],
              next_cursor: 'p2',
            }),
      'GET /workflows/wf_draft': json(workflow('draft', 'wf_draft')),
      'GET /workflows/wf_draft/versions': json({
        workflow_id: 'wf_draft',
        published_version: null,
        draft_changed: true,
        versions: [],
        next_before: null,
      }),
    });
    const { code, out, err } = await run(['pull', '--all'], api.fetch, { cwd: root });
    expect(code).toBe(EXIT.failed);
    expect(readdirSync(join(root, 'flows'))).toEqual(['wf_cli.json']);
    expect(JSON.parse(readFileSync(join(root, 'flows', 'wf_cli.json'), 'utf8'))).toEqual(
      definition('hi'),
    );
    expect(err).toEqual([
      'skipped odd id: not a plain name; pull it with --out <file>',
      'skipped wf_draft: no serving version; pull --all --draft takes drafts',
    ]);
    expect(out).toEqual([`pulled 1 workflow to ${join(root, 'flows')}`]);

    const drafts = await run(['pull', '--all', '--draft'], api.fetch, { cwd: root });
    expect(readdirSync(join(root, 'flows')).sort()).toEqual(['wf_cli.json', 'wf_draft.json']);
    expect(drafts.code).toBe(EXIT.failed);
  });

  it('REQ-504: pull --all reads the graded list and takes no id or --out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-504-'));
    const api = server({ 'GET /workflows': json([workflow('published')]) });
    const { code, out } = await run(['pull', '--all'], api.fetch, { cwd: dir });
    expect(code).toBe(EXIT.ok);
    expect(out).toEqual([`pulled 1 workflow to ${join(dir, 'relay', 'workflows')}`]);
    expect((await run(['pull', '--all', 'wf_cli'], api.fetch)).code).toBe(EXIT.usage);
    expect((await run(['pull', '--all', '--out', 'x.json'], api.fetch)).code).toBe(EXIT.usage);
  });
});
