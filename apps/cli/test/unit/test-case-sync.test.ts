import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { fakeApi, run, type Call } from '../support/fake-api.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'relay-337-'));

const served = {
  id: 'wf_cli',
  name: 'CLI',
  trigger: { type: 'manual' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#c', message: 'hi' } }],
};
const workflow = {
  id: 'wf_cli',
  name: 'CLI',
  description: null,
  status: 'published',
  trigger_type: 'manual',
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:00.000Z',
  published_at: '2026-12-08T00:00:00.000Z',
  definition: served,
};
const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

const ships = { trigger: { body: { order_id: 'ord_1' } }, expect: { status: 'succeeded' } };
const held = { http: { lookup: { status: 200, body: { state: 'held' } } } };
const saved = (name: string, body: unknown) => ({
  name,
  case: body,
  revision: 1,
  updated_at: '2026-12-08T00:00:00.000Z',
});

/** wf_cli serves version 1, unchanged from `served`, with these saved test cases. */
function server(cases: unknown[] | null, extra: Record<string, (call: Call) => Response> = {}) {
  return fakeApi({
    'GET /workflows/wf_cli': json(workflow),
    'GET /workflows/wf_cli/versions': json({
      workflow_id: 'wf_cli',
      published_version: 1,
      draft_changed: false,
      versions: [],
      next_before: null,
    }),
    'GET /workflows/wf_cli/versions/1': json({
      version: 1,
      created_at: '2026-12-08T00:00:00.000Z',
      serving: true,
      workflow_id: 'wf_cli',
      definition: served,
    }),
    'POST /workflows/validate': json({ valid: true, errors: [], warnings: [], lint: [] }),
    'GET /workflows/wf_cli/test-cases':
      cases === null
        ? json({ error: { code: 'not_found', message: 'Route not found' } }, 404)
        : json({ test_cases: cases }),
    ...extra,
  });
}

function workspace(cases: Record<string, string>): { cwd: string; file: string } {
  const cwd = tmp();
  const file = join(cwd, 'wf_cli.json');
  writeFileSync(file, JSON.stringify(served));
  const dir = join(cwd, 'relay', 'tests', 'wf_cli');
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(cases)) writeFileSync(join(dir, name), text);
  return { cwd, file };
}

const puts = (calls: readonly Call[]) => calls.filter((c) => c.method === 'PUT');

describe('relay pull and deploy carry test cases (REQ-337)', () => {
  it('REQ-337: pull writes each saved case as stable JSON beside the workflow, and names a local-only case', async () => {
    const { cwd } = workspace({ 'mine.json': '{}' });
    const api = server([saved('ships', ships), saved('held', held)]);
    const res = await run(['pull', 'wf_cli'], api.fetch, { cwd });
    const dir = join(cwd, 'relay', 'tests', 'wf_cli');
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toEqual([
      `pulled wf_cli version 1 to ${join(cwd, 'relay', 'workflows', 'wf_cli.json')}`,
      `pulled 2 test cases to ${dir}`,
      "kept mine.json: a local test case the server doesn't have",
    ]);
    expect(readdirSync(dir).sort()).toEqual(['held.json', 'mine.json', 'ships.json']);
    const text = readFileSync(join(dir, 'ships.json'), 'utf8');
    expect(text.indexOf('"expect"')).toBeLessThan(text.indexOf('"trigger"'));
    expect(JSON.parse(text)).toEqual(ships);
  });

  it('REQ-337: a pulled case deploys back unchanged, so a round trip saves nothing', async () => {
    const { cwd, file } = workspace({});
    const api = server([saved('ships', ships)]);
    await run(['pull', 'wf_cli'], api.fetch, { cwd });
    const res = await run(['deploy', file], api.fetch, { cwd });
    expect([res.code, res.out]).toEqual([EXIT.ok, ['unchanged wf_cli version 1']]);
    expect(puts(api.calls)).toEqual([]);
  });

  it('REQ-337: deploy saves new and changed cases only, and names a case only the server has', async () => {
    const { cwd, file } = workspace({
      'ships.json': JSON.stringify({ ...ships, expect: { status: 'failed' } }),
      'held.json': JSON.stringify(held),
      'same.json': JSON.stringify(ships),
    });
    const api = server([saved('ships', ships), saved('same', ships), saved('old', held)], {
      'PUT /workflows/wf_cli/test-cases/ships': json(saved('ships', ships)),
      'PUT /workflows/wf_cli/test-cases/held': json(saved('held', held)),
    });
    const res = await run(['deploy', file], api.fetch, { cwd });
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toEqual([
      'unchanged wf_cli version 1',
      'saved 2 test cases',
      'kept old: on the server, not in relay/tests/wf_cli',
    ]);
    expect(puts(api.calls).map((c) => c.path)).toEqual([
      '/workflows/wf_cli/test-cases/held',
      '/workflows/wf_cli/test-cases/ships',
    ]);
    expect(JSON.parse(puts(api.calls)[1]?.body ?? '')).toEqual({
      case: { ...ships, expect: { status: 'failed' } },
    });
  });

  it("REQ-337: deploy names each case it can't read or save, still saves the rest, and exits 1", async () => {
    const { cwd, file } = workspace({
      'bad name.json': '{}',
      'broken.json': '{',
      'shape.json': JSON.stringify({ definition: served }),
      'full.json': JSON.stringify(ships),
      'fine.json': JSON.stringify(held),
    });
    const outside = join(tmp(), 'secret.json');
    writeFileSync(outside, '{}');
    symlinkSync(outside, join(cwd, 'relay', 'tests', 'wf_cli', 'link.json'));
    const api = server([], {
      'PUT /workflows/wf_cli/test-cases/full': json(
        { error: { code: 'test_case_limit_reached', message: 'A workflow keeps at most 20' } },
        409,
      ),
      'PUT /workflows/wf_cli/test-cases/fine': json(saved('fine', held)),
    });
    const res = await run(['deploy', file], api.fetch, { cwd });
    expect(res.code).toBe(EXIT.failed);
    expect(res.out).toEqual(['unchanged wf_cli version 1', 'saved 1 test case']);
    const err = res.err.join('\n');
    expect(err).toContain('skipped relay/tests/wf_cli/bad name.json: a case name is');
    expect(err).toContain('skipped relay/tests/wf_cli/broken.json: not valid JSON');
    expect(err).toContain('skipped relay/tests/wf_cli/shape.json:');
    expect(err).toContain('test case full:');
    expect(err).toContain('A workflow keeps at most 20');
    // A symlink is never read, so nothing outside the folder is uploaded; it is named.
    expect(err).toContain('skipped relay/tests/wf_cli/link.json: not a regular file');
    expect(puts(api.calls).map((c) => c.path)).toEqual([
      '/workflows/wf_cli/test-cases/fine',
      '/workflows/wf_cli/test-cases/full',
    ]);
  });

  it('REQ-337: a server without test cases says so on deploy, and nothing is asked when there are none locally', async () => {
    const { cwd, file } = workspace({ 'ships.json': JSON.stringify(ships) });
    const graded = server(null);
    const res = await run(['deploy', file], graded.fetch, { cwd });
    expect(res.code).toBe(EXIT.ok);
    expect(res.err).toEqual([
      'test cases not saved: this server keeps none (production profile only)',
    ]);

    const empty = workspace({});
    const api = server([saved('ships', ships)]);
    expect((await run(['deploy', empty.file], api.fetch, { cwd: empty.cwd })).code).toBe(EXIT.ok);
    expect(api.calls.some((c) => c.path.endsWith('/test-cases'))).toBe(false);
  });

  it("REQ-337: pull refuses a server case name that isn't a plain file name, and never writes through a link", async () => {
    const { cwd } = workspace({});
    const dir = join(cwd, 'relay', 'tests', 'wf_cli');
    const target = join(tmp(), 'bashrc');
    writeFileSync(target, 'keep me');
    symlinkSync(target, join(dir, 'linked.json'));
    const api = server([
      saved('../../../escape', ships),
      saved('linked', ships),
      saved('ok', held),
    ]);
    const res = await run(['pull', 'wf_cli'], api.fetch, { cwd });
    expect(res.code).toBe(EXIT.failed);
    expect(res.err).toEqual([
      'skipped a test case of wf_cli: "../../../escape" is not a plain name',
      'skipped relay/tests/wf_cli/linked.json: not a regular file',
    ]);
    expect(readFileSync(target, 'utf8')).toBe('keep me');
    expect(existsSync(join(cwd, 'escape.json'))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(['linked.json', 'ok.json']);
  });

  it('REQ-337: pull --all writes cases too, a failed case read is named and the rest still pull, and --out writes none', async () => {
    const { cwd } = workspace({});
    const api = server([saved('ships', ships)], {
      'GET /workflows': json({
        workflows: [workflow, { ...workflow, id: 'wf_two' }],
        next_cursor: null,
      }),
      'GET /workflows/wf_two': json({ ...workflow, id: 'wf_two' }),
      'GET /workflows/wf_two/versions': json({
        workflow_id: 'wf_two',
        published_version: null,
        draft_changed: true,
        versions: [],
        next_before: null,
      }),
    });
    const all = await run(['pull', '--all', '--draft'], api.fetch, { cwd });
    expect(all.code).toBe(EXIT.failed);
    expect(readFileSync(join(cwd, 'relay', 'tests', 'wf_cli', 'ships.json'), 'utf8')).toContain(
      '"order_id": "ord_1"',
    );
    // wf_two's case read gets the fake's 599: named, and the summary still prints.
    expect(all.err.join('\n')).toContain('test cases of wf_two:');
    expect(all.out.at(-1)).toBe(`pulled 2 workflows to ${join(cwd, 'relay', 'workflows')}`);

    const elsewhere = workspace({});
    const api2 = server([saved('ships', ships)]);
    const one = await run(['pull', 'wf_cli', '--out', join(elsewhere.cwd, 'x.json')], api2.fetch, {
      cwd: elsewhere.cwd,
    });
    expect(one.code).toBe(EXIT.ok);
    expect(api2.calls.some((c) => c.path.endsWith('/test-cases'))).toBe(false);
  });

  it('REQ-337: pull from a subfolder of a repository writes where preview and deploy read, and a graded server is silent', async () => {
    const root = tmp();
    execFileSync('git', ['init', '-q', root]);
    mkdirSync(join(root, 'sub'));
    const api = server([saved('ships', ships)]);
    expect((await run(['pull', 'wf_cli'], api.fetch, { cwd: join(root, 'sub') })).code).toBe(
      EXIT.ok,
    );
    expect(existsSync(join(root, 'relay', 'tests', 'wf_cli', 'ships.json'))).toBe(true);

    const graded = await run(['pull', 'wf_cli'], server(null).fetch, { cwd: tmp() });
    expect([graded.code, graded.err]).toEqual([EXIT.ok, []]);
    expect(graded.out).toHaveLength(1);
  });

  it('REQ-337: pull names the cases of a workflow whose id is too long for a tests folder', async () => {
    const long = `wf_${'x'.repeat(110)}`;
    const api = fakeApi({
      [`GET /workflows/${long}`]: json({ ...workflow, id: long }),
      [`GET /workflows/${long}/versions`]: json({
        workflow_id: long,
        published_version: null,
        draft_changed: true,
        versions: [],
        next_before: null,
      }),
      [`GET /workflows/${long}/test-cases`]: json({ test_cases: [saved('ships', ships)] }),
    });
    const res = await run(['pull', long, '--draft'], api.fetch, { cwd: tmp() });
    expect(res.code).toBe(EXIT.failed);
    expect(res.err).toEqual([
      `test cases of ${long} not pulled: a tests folder takes an id of 100 characters at most`,
    ]);
  });
});
