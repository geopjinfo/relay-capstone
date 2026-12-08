import { EvalSuiteSave } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { importAll, importSuite, type ImportDeps } from '../../../examples/eval-suites/import.js';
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
