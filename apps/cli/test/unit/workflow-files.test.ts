import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { loadCliConfig } from '../../src/config.js';
import { fakeApi, run, testConfig, type Call } from '../support/fake-api.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'relay-502-'));

const served = {
  id: 'wf_cli',
  name: 'CLI',
  trigger: { type: 'webhook', secret: '[Redacted]' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'say',
      type: 'notify',
      params: { channel: 'chat', to: '#c', message: 'hi' },
      next: 'end',
    },
    { id: 'end', type: 'notify', params: { message: 'bye', channel: 'chat', to: '#c' } },
  ],
};
const workflow = (status: string, definition: unknown = served) => ({
  id: 'wf_cli',
  name: 'CLI',
  description: null,
  status,
  trigger_type: 'webhook',
  created_at: '2026-12-04T00:00:00.000Z',
  updated_at: '2026-12-04T00:00:00.000Z',
  published_at: status === 'published' ? '2026-12-04T00:00:00.000Z' : null,
  definition,
});
const versions = (published: number | null, draftChanged = false) => ({
  workflow_id: 'wf_cli',
  published_version: published,
  draft_changed: draftChanged,
  versions: [],
  next_before: null,
});
const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });
const notFound = json({ error: { code: 'not_found', message: 'Workflow wf_cli not found' } }, 404);

/** A server that serves version 2 of wf_cli, plus whatever `extra` adds or replaces. */
function server(extra: Record<string, (call: Call) => Response> = {}) {
  return fakeApi({
    // No test case routes, as an api before REQ-337 or the graded profile answers.
    'GET /workflows/wf_cli/test-cases': notFound,
    'GET /workflows/wf_cli': json(workflow('published')),
    'GET /workflows/wf_cli/versions': json(versions(2)),
    'GET /workflows/wf_cli/versions/2': json({
      version: 2,
      created_at: '2026-12-04T00:00:00.000Z',
      serving: true,
      workflow_id: 'wf_cli',
      definition: served,
    }),
    'POST /workflows/validate': json({ valid: true, errors: [], warnings: [], lint: [] }),
    'PUT /workflows/wf_cli': json(workflow('draft')),
    'POST /workflows': json(workflow('draft'), 201),
    'POST /workflows/wf_cli/publish': json({ ...workflow('published'), warnings: [] }),
    ...extra,
  });
}
function file(definition: unknown): string {
  const path = join(tmp(), 'wf_cli.json');
  writeFileSync(path, JSON.stringify(definition));
  return path;
}
const writes = (calls: readonly Call[]) =>
  calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');

describe('relay CLI workflow files', () => {
  it('REQ-502: login checks the token from stdin, saves it 0600, and logout deletes it', async () => {
    const loginFile = join(tmp(), 'relay', 'config.json');
    // An old file with loose permissions is replaced, not written into.
    mkdirSync(join(loginFile, '..'), { recursive: true });
    writeFileSync(loginFile, '{}');
    chmodSync(loginFile, 0o644);
    const api = fakeApi({ 'GET /workflows': json([]) });
    const ok = await run(['login', '--url', 'https://relay.example'], api.fetch, {
      config: testConfig(loginFile),
      readStdin: () => Promise.resolve('tok_new\n'),
    });
    expect([ok.code, ok.out]).toEqual([EXIT.ok, ['logged in to https://relay.example']]);
    expect(api.calls[0]?.path).toBe('/workflows?limit=1');
    expect(api.calls[0]?.headers.get('authorization')).toBe('Bearer tok_new');
    expect(JSON.parse(readFileSync(loginFile, 'utf8'))).toEqual({
      url: 'https://relay.example',
      token: 'tok_new',
    });
    expect(statSync(loginFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(loginFile, '..')).mode & 0o777).toBe(0o700);

    const out = await run(['logout'], undefined, { config: testConfig(loginFile) });
    expect([out.code, existsSync(loginFile)]).toEqual([EXIT.ok, false]);
    expect((await run(['logout'], undefined, { config: testConfig(loginFile) })).out).toEqual([
      'not logged in',
    ]);
  });

  it('REQ-502: login saves nothing for a refused token, and needs a token on stdin', async () => {
    const loginFile = join(tmp(), 'relay', 'config.json');
    const refused = fakeApi({
      'GET /workflows': json({ error: { code: 'unauthorized', message: 'bad token' } }, 401),
    });
    const bad = await run(['login'], refused.fetch, {
      config: testConfig(loginFile),
      readStdin: () => Promise.resolve('tok_bad'),
    });
    expect([bad.code, bad.err, existsSync(loginFile)]).toEqual([
      EXIT.failed,
      ['401 unauthorized: bad token'],
      false,
    ]);
    const empty = await run(['login'], refused.fetch, {
      config: testConfig(loginFile),
      readStdin: () => Promise.resolve(' \n'),
    });
    expect(empty.code).toBe(EXIT.usage);
    const ftp = await run(['login', '--url', 'ftp://relay.example'], refused.fetch, {
      config: testConfig(loginFile),
      readStdin: () => Promise.resolve('tok'),
    });
    expect([ftp.code, ftp.err[0]]).toEqual([
      EXIT.usage,
      'relay: --url must be an http or https url',
    ]);
    expect(refused.calls).toHaveLength(1);
    const down = await run(
      ['login', '--url', 'http://127.0.0.1:9'],
      () => Promise.reject(new TypeError('fetch failed')),
      { config: testConfig(loginFile), readStdin: () => Promise.resolve('tok') },
    );
    expect([down.code, down.err]).toEqual([
      EXIT.failed,
      ["relay: can't reach http://127.0.0.1:9: fetch failed"],
    ]);
  });

  it('REQ-502: the saved login is read back, env wins, and its token only goes to its url', () => {
    const XDG_CONFIG_HOME = tmp();
    const loginFile = join(XDG_CONFIG_HOME, 'relay', 'config.json');
    expect(loadCliConfig({ XDG_CONFIG_HOME }).ok).toBe(true);
    const save = (text: string) => {
      const dir = join(XDG_CONFIG_HOME, 'relay');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(loginFile, text);
    };
    save(JSON.stringify({ url: 'https://relay.example', token: 'tok_saved' }));
    expect(loadCliConfig({ XDG_CONFIG_HOME })).toEqual({
      ok: true,
      config: { url: 'https://relay.example', token: 'tok_saved', loginFile },
    });
    expect(loadCliConfig({ XDG_CONFIG_HOME, RELAY_TOKEN: 'tok_env' })).toMatchObject({
      config: { url: 'https://relay.example', token: 'tok_env' },
    });
    expect(loadCliConfig({ XDG_CONFIG_HOME, RELAY_URL: 'https://elsewhere.example' })).toEqual({
      ok: true,
      config: { url: 'https://elsewhere.example', loginFile },
    });
    save('{"token": 1}');
    const problem = `ignoring ${loginFile}: not a saved login; run relay logout, then relay login`;
    expect(loadCliConfig({ XDG_CONFIG_HOME, RELAY_TOKEN: 'tok_env' })).toEqual({
      ok: true,
      config: { url: 'http://localhost:8080', token: 'tok_env', loginFile, loginProblem: problem },
    });
  });

  it('REQ-502: a broken login file is ignored with a warning and logout still removes it', async () => {
    const XDG_CONFIG_HOME = tmp();
    const loginFile = join(XDG_CONFIG_HOME, 'relay', 'config.json');
    mkdirSync(loginFile, { recursive: true });
    const unreadable = loadCliConfig({ XDG_CONFIG_HOME });
    expect(unreadable.ok && unreadable.config.loginProblem).toMatch(/^ignoring .*EISDIR/);
    rmSync(loginFile, { recursive: true });
    writeFileSync(loginFile, 'not json');
    const loaded = loadCliConfig({ XDG_CONFIG_HOME });
    if (!loaded.ok) throw new Error('config refused');
    const api = fakeApi({
      'GET /runs/run_1': json({ run_id: 'run_1', status: 'succeeded', steps: [], error: null }),
    });
    const tailed = await run(['tail', 'run_1'], api.fetch, { config: loaded.config });
    expect([tailed.code, tailed.err]).toEqual([
      EXIT.ok,
      [`relay: ${loaded.config.loginProblem ?? ''}`],
    ]);
    const out = await run(['logout'], undefined, { config: loaded.config });
    expect([out.code, out.err, existsSync(loginFile)]).toEqual([EXIT.ok, [], false]);

    // A directory where the file should be can't be cleaned up for the user, so both say so.
    mkdirSync(loginFile);
    const stuck = await run(['logout'], undefined, { config: loaded.config });
    expect(stuck.code).toBe(EXIT.usage);
    expect(stuck.err[0]).toMatch(/^relay: can't remove .*; remove it by hand/);
    const login = await run(['login'], fakeApi({ 'GET /workflows': json([]) }).fetch, {
      config: loaded.config,
      readStdin: () => Promise.resolve('tok'),
    });
    expect([login.code, login.err.at(-2)]).toEqual([
      EXIT.usage,
      expect.stringMatching(/^relay: can't write .*; remove it by hand/),
    ]);
    expect(readdirSync(join(loginFile, '..'))).toEqual(['config.json']);
  });

  it('REQ-502: pull writes the serving version as stable sorted JSON', async () => {
    const cwd = tmp();
    const api = server();
    const res = await run(['pull', 'wf_cli'], api.fetch, { cwd });
    const path = join(cwd, 'relay', 'workflows', 'wf_cli.json');
    expect([res.code, res.out]).toEqual([EXIT.ok, [`pulled wf_cli version 2 to ${path}`]]);
    const text = readFileSync(path, 'utf8');
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.indexOf('"entry"')).toBeLessThan(text.indexOf('"id"'));
    // Node order is kept; only object keys are sorted.
    expect(text.indexOf('"say"')).toBeLessThan(text.indexOf('"end"'));
    expect(text).toContain('"channel": "chat",\n        "message": "bye"');
    expect(JSON.parse(text)).toEqual(served);
    // Pulling again writes the same bytes.
    await run(['pull', 'wf_cli', '--out', join(cwd, 'again.json')], api.fetch);
    expect(readFileSync(join(cwd, 'again.json'), 'utf8')).toBe(text);
  });

  it('REQ-502: pull needs --draft when nothing serves, and --out for an id that is not a plain name', async () => {
    const cwd = tmp();
    const draftOnly = server({
      'GET /workflows/wf_cli': json(workflow('draft', { ...served, name: 'Draft' })),
      'GET /workflows/wf_cli/versions': json(versions(null, true)),
    });
    const refused = await run(['pull', 'wf_cli'], draftOnly.fetch, { cwd });
    expect([refused.code, refused.err]).toEqual([
      EXIT.failed,
      ['wf_cli has no serving version; pull --draft takes the stored draft'],
    ]);
    const out = join(cwd, 'draft.json');
    const draft = await run(['pull', 'wf_cli', '--draft', '--out', out], draftOnly.fetch);
    expect(draft.code).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ name: 'Draft' });

    const odd = await run(['pull', '../wf'], server().fetch, { cwd });
    expect([odd.code, odd.err[0]]).toEqual([EXIT.usage, 'relay: ../wf needs --out <file>']);
    const missing = await run(
      ['pull', 'wf_cli'],
      server({ 'GET /workflows/wf_cli': notFound }).fetch,
    );
    expect([missing.code, missing.err]).toEqual([
      EXIT.failed,
      ['404 not_found: Workflow wf_cli not found'],
    ]);
  });

  it('REQ-502: pull and diff fall back to the published definition where versions are absent (graded)', async () => {
    const api = server({ 'GET /workflows/wf_cli/versions': notFound });
    const out = join(tmp(), 'g.json');
    const res = await run(['pull', 'wf_cli', '--out', out], api.fetch);
    expect([res.code, res.out]).toEqual([EXIT.ok, [`pulled wf_cli to ${out}`]]);
    expect((await run(['diff', out], api.fetch)).out).toEqual([
      'comparing with wf_cli as published',
      'no changes',
    ]);
  });

  it('REQ-502: diff prints each change by path, never a secret, and --exit-code is 4 on changes', async () => {
    const local = {
      ...served,
      trigger: { type: 'webhook', secret: 'whsec_local_value' },
      limits: { max_steps: 9 },
      nodes: [
        { id: 'end', type: 'notify', params: { channel: 'chat', to: '#c', message: 'bye' } },
        {
          id: 'say',
          type: 'notify',
          params: { channel: 'chat', to: '#c', message: 'hi' },
          next: 'end',
        },
        { id: 'extra', type: 'notify', params: { channel: 'chat', to: '#d', message: 'x' } },
      ],
    };
    const api = server();
    const path = file(local);
    const res = await run(['diff', path], api.fetch);
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toEqual([
      'comparing with wf_cli version 2',
      '~ limits.max_steps: 5 -> 9',
      '+ nodes.extra: {"id":"extra","params":{"channel":"chat","message":"x","to":"#d"},"type":"notify"}',
    ]);
    expect(res.out.join('\n')).not.toContain('whsec_local_value');
    expect((await run(['diff', path, '--exit-code'], api.fetch)).code).toBe(EXIT.changed);
    expect((await run(['diff', file(served), '--exit-code'], api.fetch)).out).toEqual([
      'comparing with wf_cli version 2',
      'no changes',
    ]);
    expect(writes(api.calls)).toEqual([]);
  });

  it('REQ-502: diff names a new workflow and compares with the draft when nothing serves', async () => {
    const gone = await run(
      ['diff', file(served), '--exit-code'],
      server({ 'GET /workflows/wf_cli': notFound }).fetch,
    );
    expect([gone.code, gone.out]).toEqual([
      EXIT.changed,
      ['wf_cli is not on the server; deploy creates it'],
    ]);
    const draftOnly = server({
      'GET /workflows/wf_cli': json(workflow('draft', { ...served, name: 'Old' })),
      'GET /workflows/wf_cli/versions': json(versions(null, true)),
    });
    expect((await run(['diff', file(served)], draftOnly.fetch)).out).toEqual([
      'comparing with the draft of wf_cli (nothing serves)',
      '~ name: "Old" -> "CLI"',
    ]);
  });

  it('REQ-378: a pulled file is the dry run of a push: diff shows no change until it is edited, then deploy publishes it', async () => {
    const cwd = tmp();
    const api = server();
    expect((await run(['pull', 'wf_cli'], api.fetch, { cwd })).code).toBe(EXIT.ok);
    const path = join(cwd, 'relay', 'workflows', 'wf_cli.json');
    expect((await run(['diff', path, '--exit-code'], api.fetch)).code).toBe(EXIT.ok);
    writeFileSync(path, JSON.stringify({ ...served, name: 'Edited' }));
    expect((await run(['diff', path, '--exit-code'], api.fetch)).code).toBe(EXIT.changed);
    expect(writes(api.calls)).toEqual([]);
    expect((await run(['deploy', path], api.fetch, { cwd })).code).toBe(EXIT.ok);
    expect(writes(api.calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      'PUT /workflows/wf_cli',
      'POST /workflows/wf_cli/publish',
    ]);
  });

  it('REQ-502: deploy updates and publishes a changed workflow, and creates a new one', async () => {
    const changed = { ...served, name: 'Renamed' };
    const api = server();
    const res = await run(['deploy', file(changed)], api.fetch);
    expect([res.code, res.out]).toEqual([EXIT.ok, ['deployed wf_cli version 2']]);
    expect(writes(api.calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      'PUT /workflows/wf_cli',
      'POST /workflows/wf_cli/publish',
    ]);
    expect(JSON.parse(api.calls.find((c) => c.method === 'PUT')?.body ?? '')).toEqual(changed);

    let created = false;
    const fresh = server({
      'GET /workflows/wf_cli': () => (created ? json(workflow('published'))() : notFound()),
      'POST /workflows': () => {
        created = true;
        return json(workflow('draft'), 201)();
      },
      'POST /workflows/wf_cli/publish': json({
        ...workflow('published'),
        warnings: [{ code: 'approval_path', message: 'no approval before x' }],
      }),
    });
    const made = await run(['deploy', file(changed)], fresh.fetch);
    expect(made.out).toEqual([
      'warning approval_path: no approval before x',
      'deployed wf_cli version 2',
    ]);
    expect(writes(fresh.calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /workflows',
      'POST /workflows/wf_cli/publish',
    ]);
  });

  it('REQ-502: deploy writes nothing when unchanged unless --force, or when validate refuses', async () => {
    const api = server();
    const same = await run(['deploy', file(served)], api.fetch);
    expect([same.code, same.out, writes(api.calls)]).toEqual([
      EXIT.ok,
      ['unchanged wf_cli version 2'],
      [],
    ]);
    const forced = await run(['deploy', file(served), '--force'], api.fetch);
    expect([forced.code, writes(api.calls).length]).toEqual([EXIT.ok, 2]);

    const live = server({ 'GET /workflows/wf_cli/versions': json(versions(2, true)) });
    await run(['deploy', file(served)], live.fetch);
    expect(writes(live.calls)).toHaveLength(2);

    const invalid = server({
      'POST /workflows/validate': json({
        valid: false,
        errors: [{ code: 'dangling_next', message: 'say.next names no node' }],
        warnings: [],
        lint: [],
      }),
    });
    const bad = await run(['deploy', file({ ...served, name: 'X' })], invalid.fetch);
    expect([bad.code, bad.out, writes(invalid.calls)]).toEqual([
      EXIT.failed,
      ['error dangling_next: say.next names no node', 'invalid'],
      [],
    ]);
    const shape = await run(['deploy', file({ id: 'wf_cli' })], api.fetch);
    expect([shape.code, shape.out.at(-1)]).toEqual([EXIT.failed, 'invalid']);
  });

  it('REQ-502: deploy goes on without validate where the profile lacks it, and reports a refused publish', async () => {
    const graded = server({
      'POST /workflows/validate': notFound,
      'GET /workflows/wf_cli/versions': notFound,
      'POST /workflows/wf_cli/publish': json(
        {
          error: {
            code: 'validation_failed',
            message: 'definition is invalid',
            details: [{ code: 'unknown_node_type', message: 'nodes.0.type' }],
          },
        },
        422,
      ),
    });
    const res = await run(['deploy', file({ ...served, name: 'X' })], graded.fetch);
    expect([res.code, res.err]).toEqual([
      EXIT.failed,
      ['422 validation_failed: definition is invalid', '  unknown_node_type: nodes.0.type'],
    ]);
  });

  /** A server where an update without live edit takes wf_cli out of service (D-024). */
  function unpublishing(extra: Record<string, (call: Call) => Response>, graded = false) {
    let serving = true;
    const api = server({
      'GET /workflows/wf_cli': () => json(workflow(serving ? 'published' : 'draft'))(),
      'GET /workflows/wf_cli/versions': () =>
        graded ? notFound() : json(versions(serving ? 2 : null, !serving))(),
      'PUT /workflows/wf_cli': () => {
        serving = false;
        return json(workflow('draft'))();
      },
      'POST /workflows/wf_cli/versions/2/rollback': () => {
        serving = true;
        return json(workflow('published'))();
      },
      ...extra,
    });
    return api;
  }
  const refusedPublish = json(
    { error: { code: 'forbidden', message: 'needs workflows:publish' } },
    403,
  );

  it('REQ-502: a failed publish after the update puts back the version that served', async () => {
    const prod = unpublishing({ 'POST /workflows/wf_cli/publish': refusedPublish });
    const res = await run(['deploy', file({ ...served, name: 'X' })], prod.fetch);
    expect([res.code, res.err]).toEqual([
      EXIT.failed,
      ['403 forbidden: needs workflows:publish', 'restored wf_cli version 2, which served before'],
    ]);
    expect(prod.calls.at(-1)?.path).toBe('/workflows/wf_cli/versions/2/rollback');

    let publishes = 0;
    const graded = unpublishing(
      {
        'POST /workflows/validate': notFound,
        'POST /workflows/wf_cli/publish': () =>
          ++publishes === 1
            ? json({ error: { code: 'unknown_node_type', message: 'bad' } }, 422)()
            : json(workflow('published'))(),
      },
      true,
    );
    const back = await run(['deploy', file({ ...served, name: 'X' })], graded.fetch);
    expect(back.err).toEqual([
      '422 unknown_node_type: bad',
      'restored wf_cli, which served before',
    ]);
    const puts = graded.calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c): unknown => JSON.parse(c.body))).toEqual([
      { ...served, name: 'X' },
      served,
    ]);
  });

  it('REQ-502: a dropped connection on publish also puts back the serving version', async () => {
    const api = unpublishing({});
    const dropping = async (request: Request): Promise<Response> =>
      request.url.endsWith('/publish')
        ? Promise.reject(new TypeError('fetch failed'))
        : api.fetch(request);
    const res = await run(['deploy', file({ ...served, name: 'X' })], dropping);
    expect([res.code, res.err]).toEqual([
      EXIT.failed,
      [
        "relay: can't reach http://relay.test: fetch failed",
        'restored wf_cli version 2, which served before',
      ],
    ]);
  });

  it("REQ-502: a restore without versions says when the file's secret now serves", async () => {
    let publishes = 0;
    const api = unpublishing(
      {
        'POST /workflows/validate': notFound,
        'POST /workflows/wf_cli/publish': () =>
          ++publishes === 1
            ? json({ error: { code: 'unknown_node_type', message: 'bad' } }, 422)()
            : json(workflow('published'))(),
      },
      true,
    );
    const local = { ...served, name: 'X', trigger: { type: 'webhook', secret: 'whsec_new' } };
    const res = await run(['deploy', file(local)], api.fetch);
    expect(res.err).toEqual([
      '422 unknown_node_type: bad',
      'restored wf_cli, which served before',
      '  its trigger secret is the one in the file, not the one that served before',
    ]);
  });

  it('REQ-502: a restore without versions names each credential header the file changed (#257)', async () => {
    let publishes = 0;
    const api = unpublishing(
      {
        'POST /workflows/validate': notFound,
        'POST /workflows/wf_cli/publish': () =>
          ++publishes === 1
            ? json({ error: { code: 'unknown_node_type', message: 'bad' } }, 422)()
            : json(workflow('published'))(),
      },
      true,
    );
    const local = {
      ...served,
      name: 'X',
      nodes: [
        {
          id: 'call',
          type: 'http_request',
          params: {
            method: 'POST',
            url: 'https://api.example.com/x',
            headers: {
              Authorization: 'Bearer new-token',
              'X-Trace': 'kept',
              'X-Api-Key': '[Redacted]',
            },
          },
          next: null,
        },
      ],
    };
    const res = await run(['deploy', file(local)], api.fetch);
    expect(res.err).toEqual([
      '422 unknown_node_type: bad',
      'restored wf_cli, which served before',
      "  node call's Authorization header is the one in the file, not the one that served before",
    ]);
  });

  it('REQ-502: deploy says the workflow no longer serves when the restore fails too', async () => {
    const api = unpublishing({
      'POST /workflows/wf_cli/publish': refusedPublish,
      'POST /workflows/wf_cli/versions/2/rollback': refusedPublish,
    });
    const res = await run(['deploy', file({ ...served, name: 'X' })], api.fetch);
    expect(res.err).toEqual([
      '403 forbidden: needs workflows:publish',
      'wf_cli is now a draft and nothing serves; fix the file and deploy again',
    ]);
  });

  it('REQ-502: run triggers and follows the run like trigger --tail', async () => {
    const api = fakeApi({
      'POST /workflows/wf_cli/trigger': json({ run_id: 'run_1', status: 'queued' }, 202),
      'GET /runs/run_1': json({ run_id: 'run_1', status: 'succeeded', steps: [], error: null }),
    });
    const res = await run(['run', 'wf_cli', '--input', '{"a":1}'], api.fetch);
    expect([res.code, res.out]).toEqual([EXIT.ok, ['run run_1 queued', 'run run_1 succeeded']]);
    expect(JSON.parse(api.calls[0]?.body ?? '')).toEqual({ input: { a: 1 } });
  });
});
