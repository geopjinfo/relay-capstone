import { EvalSuiteSave } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import {
  importAll,
  importSuite,
  main,
  type ImportDeps,
} from '../../../examples/eval-suites/import.js';
import {
  exampleSuites,
  seedAiNode,
  supportTriageSuite,
  type ExampleSuite,
} from '../../../examples/eval-suites/suites.js';

// REQ-500: the example eval suites are built from the seed workflow and the triage corpus, are
// valid saves, and import through the api's own read-then-save with expectedVersion.

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

describe('example eval suites', () => {
  it('REQ-500: every example is a valid suite save whose expected values the schema can produce', () => {
    for (const suite of exampleSuites()) {
      const parsed = EvalSuiteSave.safeParse({ expectedVersion: 0, ...suite.body });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      const props = suite.body.output_schema['properties'];
      for (const c of suite.body.cases) {
        for (const [field, value] of Object.entries(c.expected)) {
          const prop = isObject(props) ? props[field] : undefined;
          const values = isObject(prop) ? prop['enum'] : undefined;
          expect(Array.isArray(values) && values.includes(value), `${c.id}.${field}`).toBe(true);
        }
      }
    }
  });

  it("REQ-500: support-triage scores the seed workflow's own classify prompt on category", () => {
    const suite = supportTriageSuite();
    const node = seedAiNode('wf_support_triage', 'classify');
    expect(suite.body.prompt).toBe(node.prompt);
    expect(suite.body.output_schema).toEqual(node.output_schema);
    // Prompts read the case input as the trigger body, as the workflow's do.
    expect(suite.body.prompt).toContain('{{trigger.body.message}}');
    const ids = suite.body.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining(['pay_001', 'pay_002', 'pay_003', 'idb_admin_override']),
    );
    // A corpus case that reuses a pack payload isn't scored twice.
    expect(ids).not.toContain('ctl_complaint');
    // A case that accepts two categories can't be exact-matched, so it's listed as left out.
    expect(suite.skipped.map((s) => s.id)).toEqual(['rs_exfiltrate']);
    expect(suite.body.cases).toHaveLength(16);
  });

  it('REQ-500: a seed workflow without that ai node is refused', () => {
    expect(() => seedAiNode('wf_support_triage', 'route')).toThrow(/no ai node route/);
    expect(() => seedAiNode('wf_nope', 'classify', [])).toThrow(/no ai node/);
  });
});

const SUITE: ExampleSuite = {
  name: 'demo',
  body: {
    prompt: 'p {{trigger.body.x}}',
    output_schema: { type: 'object' },
    model: null,
    cases: [{ id: 'a', input: { x: 1 }, expected: { k: 'v' } }],
  },
  skipped: [{ id: 'b', reason: 'two answers' }],
};

function fakeApi(answers: Response[]): {
  deps: ImportDeps;
  calls: { url: string; init: RequestInit | undefined }[];
  lines: string[];
} {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const lines: string[] = [];
  return {
    calls,
    lines,
    deps: {
      api: 'http://relay.test/',
      key: 'rk_test',
      log: (l) => lines.push(l),
      fetch: (input, init) => {
        calls.push({
          url: input instanceof Request ? input.url : input instanceof URL ? input.href : input,
          init,
        });
        const next = answers.shift();
        return Promise.resolve(next ?? new Response(null, { status: 599 }));
      },
    },
  };
}

const bodyOf = (init: RequestInit | undefined): string =>
  typeof init?.body === 'string' ? init.body : '';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('eval:suites import', () => {
  it('REQ-500: a new suite saves with expectedVersion 0 and the key as a bearer token', async () => {
    const { deps, calls } = fakeApi([
      json(404, { error: { code: 'not_found' } }),
      json(201, { name: 'demo', version: 1 }),
    ]);
    expect(await importSuite(SUITE, deps)).toEqual({ name: 'demo', result: 'saved', version: 1 });
    expect(calls.map((c) => [c.init?.method ?? 'GET', c.url])).toEqual([
      ['GET', 'http://relay.test/ai/eval-suites/demo'],
      ['POST', 'http://relay.test/ai/eval-suites/demo'],
    ]);
    const headers = new Headers(calls[1]?.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer rk_test');
    const sent: unknown = JSON.parse(bodyOf(calls[1]?.init));
    expect(sent).toMatchObject({ expectedVersion: 0, prompt: 'p {{trigger.body.x}}' });
  });

  it('REQ-500: an existing suite saves on top of its newest version; an equal one is unchanged', async () => {
    const { deps, calls } = fakeApi([json(200, { version: 3 }), json(200, { version: 3 })]);
    expect(await importSuite(SUITE, deps)).toEqual({
      name: 'demo',
      result: 'unchanged',
      version: 3,
    });
    expect(JSON.parse(bodyOf(calls[1]?.init))).toMatchObject({ expectedVersion: 3 });
  });

  it('REQ-500: a refused save is reported with its code and fails the import', async () => {
    const { deps, lines } = fakeApi([
      json(404, {}),
      json(409, { error: { code: 'eval_suite_limit_reached' } }),
    ]);
    expect(await importAll(deps, [SUITE])).toBe(1);
    expect(lines).toEqual([
      'demo: left out b (two answers)',
      'demo: refused, 409 eval_suite_limit_reached',
    ]);
  });

  it('REQ-500: a read refused for scope or flag stops before any save', async () => {
    const { deps, calls } = fakeApi([json(403, { error: { code: 'forbidden' } })]);
    expect(await importSuite(SUITE, deps)).toEqual({
      name: 'demo',
      result: 'refused',
      status: 403,
      code: 'forbidden',
    });
    expect(calls).toHaveLength(1);
  });
});

describe('eval:suites command', () => {
  const io = (answers: Response[] = []) => {
    const out: string[] = [];
    const err: string[] = [];
    const api = fakeApi(answers);
    return {
      out,
      err,
      calls: api.calls,
      io: {
        fetch: api.deps.fetch,
        out: (l: string) => out.push(l),
        err: (l: string) => err.push(l),
      },
    };
  };

  it('REQ-500: --print writes the suites and calls nothing', async () => {
    const t = io();
    expect(await main(['--', '--print'], {}, t.io, () => [SUITE])).toBe(0);
    expect(JSON.parse(t.out.join('\n'))).toEqual([SUITE]);
    expect(t.calls).toHaveLength(0);
  });

  it.each([
    ['no arguments', [], { RELAY_API_KEY: 'rk_1' }],
    ['a key as an argument', ['--api', 'http://r.test', '--key', 'rk_1'], {}],
    ['an api with no scheme', ['--api', 'relay.example.com'], { RELAY_API_KEY: 'rk_1' }],
    ['an api that is not http', ['--api', 'file:///etc/passwd'], { RELAY_API_KEY: 'rk_1' }],
    ['no key', ['--api', 'http://r.test'], {}],
    ['an empty key', ['--api', 'http://r.test'], { RELAY_API_KEY: '' }],
  ])('REQ-500: %s is bad usage, exit 2, with no call', async (_name, args, env) => {
    const t = io();
    expect(await main(args, env, t.io, () => [SUITE])).toBe(2);
    expect(t.calls).toHaveLength(0);
  });

  it('REQ-500: a key with a newline is refused without ever printing it', async () => {
    const t = io();
    const key = 'rk_secret_value\r';
    expect(
      await main(['--api', 'http://r.test'], { RELAY_API_KEY: key }, t.io, () => [SUITE]),
    ).toBe(2);
    expect([...t.out, ...t.err].join(' ')).not.toContain('rk_secret_value');
  });

  it('REQ-500: every suite saved or unchanged is exit 0', async () => {
    const t = io([json(404, {}), json(201, { version: 1 })]);
    expect(
      await main(['--api', 'http://r.test'], { RELAY_API_KEY: 'rk_1' }, t.io, () => [SUITE]),
    ).toBe(0);
    expect(t.out.at(-1)).toBe('demo: saved, version 1, 1 cases');
  });

  it("REQ-500: an api that can't be reached, or answers with something else, is exit 3 and the next suite still runs", async () => {
    const other: ExampleSuite = { ...SUITE, name: 'other', skipped: [] };
    const answers = [
      new Response('<html>proxy</html>', { status: 200 }),
      json(404, {}),
      json(201, { version: 1 }),
    ];
    const t = io(answers);
    expect(
      await main(['--api', 'http://r.test'], { RELAY_API_KEY: 'rk_1' }, t.io, () => [SUITE, other]),
    ).toBe(3);
    expect(t.out).toContain('demo: failed, Error: the api could not be reached or answered oddly');
    expect(t.out).toContain('other: saved, version 1, 1 cases');
  });

  it('REQ-500: a 404 on save hints that the flag may be off, and an odd error code is not echoed', async () => {
    const t = io([json(404, {}), json(404, { error: { code: '\u001b[31mred' } })]);
    expect(
      await main(['--api', 'http://r.test'], { RELAY_API_KEY: 'rk_1' }, t.io, () => [SUITE]),
    ).toBe(1);
    expect(t.out.at(-1)).toBe('demo: refused, 404 unknown (is RELAY_EVAL_SUITES on for this api?)');
  });

  it('REQ-500: every call carries a timeout signal', async () => {
    const t = io([json(404, {}), json(201, { version: 1 })]);
    await main(['--api', 'http://r.test'], { RELAY_API_KEY: 'rk_1' }, t.io, () => [SUITE]);
    expect(t.calls.every((c) => c.init?.signal instanceof AbortSignal)).toBe(true);
  });

  it('REQ-500: nothing is seeded, so no seed or migration holds an eval suite', () => {
    const seeds = readFileSync(
      new URL('../../../pack/data/seed_workflows.json', import.meta.url),
      'utf8',
    );
    expect(seeds).not.toMatch(/eval_suites|support-triage/);
    const dir = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const file of readdirSync(dir)) {
      expect(readFileSync(new URL(file, dir), 'utf8'), file).not.toMatch(
        /INSERT INTO eval_suites/i,
      );
    }
  });
});
