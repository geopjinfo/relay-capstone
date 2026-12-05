import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CatalogResponse, ErrorBody, SimulationEvent, ValidateResponse } from '@relay/contract';
import { MAX_CODE_CHECKS } from '../../../src/services/workflow-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let withCode: ApiHarness;
let packOnly: ApiHarness;
beforeAll(async () => {
  [withCode, packOnly] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([withCode.close(), packOnly.close()]);
});

const codeWorkflow = (source: string, language = 'typescript') => ({
  id: 'wf_code_publish',
  name: 'Code publish',
  trigger: { type: 'manual' },
  entry: 'count',
  limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes: [
    {
      id: 'count',
      type: 'code',
      params: {
        language,
        source,
        input: { items: '{{trigger.body.items}}' },
        output_schema: {
          type: 'object',
          properties: { total: { type: 'integer' } },
          required: ['total'],
        },
      },
      next: null,
    },
  ],
});

async function validate(h: ApiHarness, definition: unknown) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows/validate',
    headers: JSON_HEADERS,
    payload: JSON.stringify(definition),
  });
  expect(res.statusCode).toBe(200);
  return ValidateResponse.parse(JSON.parse(res.body));
}

describe('code step at publish', () => {
  it('REQ-497: with the extension on, a TypeScript code step that compiles is publishable', async () => {
    const got = await validate(
      withCode,
      codeWorkflow('return { total: (input.items as number[]).length };'),
    );
    expect(got.errors).toEqual([]);
    expect(got.valid).toBe(true);
  });

  it('REQ-497: source that does not compile is refused at publish with the parser message', async () => {
    const got = await validate(withCode, codeWorkflow('return { total: ;', 'javascript'));
    expect(got.valid).toBe(false);
    expect(got.errors.map((e) => [e.code, e.path])).toEqual([
      ['invalid_param_type', 'nodes.0.params.source'],
    ]);
    expect(got.errors[0]?.message).toMatch(/^source does not compile: SyntaxError/);
  });

  it('REQ-497: TypeScript the sandbox cannot strip is refused, not left to fail at run time', async () => {
    // An enum needs code generation, which type stripping refuses.
    const got = await validate(withCode, codeWorkflow('enum A { B } return { total: 1 };'));
    expect(got.valid).toBe(false);
    expect(got.errors.map((e) => [e.code, e.path])).toEqual([
      ['invalid_param_type', 'nodes.0.params.source'],
    ]);
  });

  it('REQ-497: publish refuses a code step that does not compile, as validate does', async () => {
    const definition = { ...codeWorkflow('return { total: ;', 'javascript'), id: 'wf_code_pub' };
    const send = (url: string, payload?: unknown) =>
      withCode.app.inject({
        method: 'POST',
        url,
        headers: JSON_HEADERS,
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
    expect((await send('/workflows', definition)).statusCode).toBe(201);
    const res = await send('/workflows/wf_code_pub/publish');
    expect(res.statusCode).toBe(422);
    const details = ErrorBody.parse(JSON.parse(res.body)).error.details ?? [];
    expect(details.map((d) => [d.code, d.path])).toEqual([
      ['invalid_param_type', 'nodes.0.params.source'],
    ]);
  });

  it('REQ-497: hostile TypeScript fails on its own and later TypeScript still compiles', async () => {
    // Deep enough to break Node's type stripper for the rest of its process (D-957), so it
    // must never be stripped in the api's own thread.
    const hostile = 'return ' + '['.repeat(5000) + ']'.repeat(5000) + ';';
    expect((await validate(withCode, codeWorkflow(hostile))).valid).toBe(false);
    const after = await validate(withCode, codeWorkflow('return { total: 1 as number };'));
    expect(after.errors).toEqual([]);
  });

  // A thread start per check: slower than the other tests by design.
  it(
    'REQ-497: one publish compiles a bounded number of distinct code steps',
    { timeout: 30_000 },
    async () => {
      const base = codeWorkflow('return { total: 0 };');
      const template = base.nodes[0];
      if (template === undefined) throw new Error('no node');
      const nodes = Array.from({ length: MAX_CODE_CHECKS + 1 }, (_, i) => ({
        ...template,
        id: `c${String(i)}`,
        params: { ...template.params, source: `return { total: ${String(i)} };` },
        next: i === MAX_CODE_CHECKS ? null : `c${String(i + 1)}`,
      }));
      const got = await validate(withCode, { ...base, entry: 'c0', nodes });
      expect(got.errors.map((e) => [e.code, e.path])).toEqual([
        ['invalid_param_type', `nodes.${String(MAX_CODE_CHECKS)}.params.source`],
      ]);
      // Not a compile error: the source was never compiled (D-1221).
      expect(got.errors[0]?.message).toBe(
        `a workflow can have at most ${String(MAX_CODE_CHECKS)} distinct code step sources; this one was not compiled`,
      );
    },
  );

  it('REQ-497: validate lints only a code step input, so templates inside its source are just text', async () => {
    const later = '{{nodes.later.output.delivered}}';
    const base = codeWorkflow(`return { total: "${later}".length };`);
    const code = base.nodes[0];
    if (code === undefined) throw new Error('no node');
    const got = await validate(withCode, {
      ...base,
      nodes: [
        { ...code, params: { ...code.params, input: { items: later } }, next: 'later' },
        {
          id: 'later',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'm' },
          next: null,
        },
      ],
    });
    expect(got.lint.map((f) => [f.code, f.path])).toEqual([
      ['template_unresolvable', 'nodes.0.params.input'],
    ]);
  });

  it('REQ-497: the catalog lists the code node only with RELAY_EXT_CATALOG, and publish follows it', async () => {
    const catalog = async (h: ApiHarness) =>
      CatalogResponse.parse(
        JSON.parse((await h.app.inject({ method: 'GET', url: '/catalog', headers: AUTH })).body),
      );
    expect((await catalog(withCode)).nodes.map((n) => n.type)).toContain('code');
    expect((await catalog(packOnly)).nodes.map((n) => n.type)).not.toContain('code');
    const refused = await validate(packOnly, codeWorkflow('return { total: 1 };'));
    expect(refused.valid).toBe(false);
    expect(refused.errors.map((e) => [e.code, e.path])).toEqual([
      ['invalid_node_type', 'nodes.0.type'],
    ]);
  });
});

describe('code step in the simulator', () => {
  const simulate = (h: ApiHarness, body: unknown) =>
    h.app.inject({
      method: 'POST',
      url: '/sandbox/simulate',
      headers: JSON_HEADERS,
      payload: JSON.stringify(body),
    });
  const events = (body: string) =>
    body
      .trimEnd()
      .split('\n')
      .map((l) => SimulationEvent.parse(JSON.parse(l)));

  it('REQ-497: runs TypeScript in the real sandbox and reports a throw as code_error', async () => {
    const counted = codeWorkflow('return { total: (input.items as number[]).length };');
    const [count] = counted.nodes;
    if (count === undefined) throw new Error('no node');
    const ok = await simulate(withCode, {
      definition: {
        ...counted,
        nodes: [
          { ...count, next: 'say' },
          {
            id: 'say',
            type: 'notify',
            params: { channel: 'chat', to: '#ops', message: 'total {{nodes.count.output.total}}' },
            next: null,
          },
        ],
      },
      trigger: { body: { items: [1, 2] } },
    });
    expect(ok.statusCode).toBe(200);
    const okEvents = events(ok.body);
    expect(okEvents[0]).toMatchObject({ type: 'step', status: 'succeeded', output: { total: 2 } });
    expect(okEvents[1]).toMatchObject({ node_id: 'say', input: { message: 'total 2' } });
    expect(okEvents.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });

    const thrown = events(
      (
        await simulate(withCode, {
          definition: codeWorkflow('throw new Error("bad row");'),
          trigger: { body: { items: [] } },
        })
      ).body,
    );
    expect(thrown.at(-1)).toMatchObject({
      type: 'end',
      status: 'failed',
      error: { code: 'code_error' },
    });
  });

  it(
    'REQ-497: a step that loops or hoards memory fails inside its limits and the api keeps serving',
    { timeout: 30_000 },
    async () => {
      for (const [source, reason] of [
        ['while (true) {}', 'time_limit'],
        ['const keep = []; for (;;) keep.push(new ArrayBuffer(1 << 20));', 'memory_limit'],
      ] as const) {
        const end = events(
          (
            await simulate(withCode, {
              definition: codeWorkflow(source, 'javascript'),
              trigger: { body: { items: [] } },
            })
          ).body,
        ).at(-1);
        expect(end?.type === 'end' ? end.error?.message : undefined, source).toMatch(
          new RegExp(`^${reason}:`),
        );
        expect(end, source).toMatchObject({
          type: 'end',
          status: 'failed',
          error: { code: 'code_error' },
        });
      }
      // A later simulation on the same api still runs its code step.
      const after = events(
        (
          await simulate(withCode, {
            definition: codeWorkflow('return { total: 1 };'),
            trigger: { body: { items: [] } },
          })
        ).body,
      ).at(-1);
      expect(after).toMatchObject({ type: 'end', status: 'succeeded' });
    },
  );

  it('REQ-497: without the extension the simulator refuses a code step', async () => {
    const res = await simulate(packOnly, {
      definition: codeWorkflow('return { total: 1 };'),
      trigger: { body: { items: [] } },
    });
    expect(res.statusCode).toBe(422);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_node_type');
  });
});
