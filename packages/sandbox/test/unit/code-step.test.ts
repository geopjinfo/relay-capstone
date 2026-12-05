import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SimulateRequest } from '@relay/contract';
import { loadCatalogs, type CodeRunner, type CodeRunRequest } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest, type SimulatedCode } from '../../src/index.js';

const catalogs = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);
const extension = catalogs.extension;
if (extension === null) throw new Error('extension catalog not loaded');

const request = (code: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_sim_code',
      name: 'sim code',
      trigger: { type: 'manual' },
      entry: 'count',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'count',
          type: 'code',
          params: {
            language: 'javascript',
            source: 'return { total: input.items.length };',
            input: { items: '{{trigger.body.items}}' },
            output_schema: {
              type: 'object',
              properties: { total: { type: 'integer' } },
              required: ['total'],
            },
            ...code,
          },
          next: 'say',
        },
        {
          id: 'say',
          type: 'notify',
          params: { channel: 'chat', to: '#c', message: 'total {{nodes.count.output.total}}' },
          next: null,
        },
      ],
    },
    trigger: { body: { items: [1, 2, 3] } },
    ...extra,
  });

/** Answers like the sandbox would, and records what it was asked. */
function fakeRunner(answer: (req: CodeRunRequest) => ReturnType<CodeRunner['run']>) {
  const asked: CodeRunRequest[] = [];
  const runner: CodeRunner = {
    run(req) {
      asked.push(req);
      return answer(req);
    },
  };
  return { runner, asked };
}

const withCode = (runner: CodeRunner): SimulatedCode => ({
  extension,
  runner,
  runCreatedAtMs: 1_700_000_000_000,
});
const options = { validation: {}, stepCeiling: DEFAULT_STEP_CEILING };

describe('code steps in the simulator', () => {
  it('REQ-497: runs a code step through the runner and hands its output on', async () => {
    const { runner, asked } = fakeRunner((req) => {
      const items = req.input['items'];
      return Promise.resolve({
        ok: true,
        output: { total: Array.isArray(items) ? items.length : -1 },
      });
    });
    const result = await simulateRequest(catalogs.pack, request(), {
      ...options,
      code: withCode(runner),
    });
    if (!result.ok) throw new Error(result.refusal.message);
    expect(asked).toEqual([
      {
        source: 'return { total: input.items.length };',
        language: 'javascript',
        input: { items: [1, 2, 3] },
        seed: null,
      },
    ]);
    expect(result.events[0]).toMatchObject({
      type: 'step',
      node_type: 'code',
      status: 'succeeded',
      output: { total: 3 },
    });
    expect(result.events[1]).toMatchObject({ node_id: 'say', input: { message: 'total 3' } });
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-497: a failing code step ends the simulation failed with code_error, no retry', async () => {
    const { runner, asked } = fakeRunner(() =>
      Promise.resolve({ ok: false, reason: 'thrown', message: 'Error: boom', stack: null }),
    );
    const result = await simulateRequest(catalogs.pack, request(), {
      ...options,
      code: withCode(runner),
    });
    if (!result.ok) throw new Error(result.refusal.message);
    expect(asked).toHaveLength(1);
    expect(result.events.at(-1)).toMatchObject({
      type: 'end',
      status: 'failed',
      node_id: 'count',
      error: { code: 'code_error' },
    });
  });

  it('REQ-497: a seeded step gets the simulation clock, and a pinned step skips the runner', async () => {
    const { runner, asked } = fakeRunner(() => Promise.resolve({ ok: true, output: { total: 9 } }));
    await simulateRequest(catalogs.pack, request({ clock: 'seeded' }), {
      ...options,
      code: withCode(runner),
    });
    expect(asked[0]?.seed?.clock).toBe(1_700_000_000_000);
    const pinned = await simulateRequest(
      catalogs.pack,
      request({}, { pins: { count: { total: 7 } } }),
      { ...options, code: withCode(runner) },
    );
    if (!pinned.ok) throw new Error(pinned.refusal.message);
    expect(asked).toHaveLength(1);
    expect(pinned.events[0]).toMatchObject({ pinned: true, output: { total: 7 } });
  });

  it('REQ-497: without the extension a code step is refused as publish refuses it', async () => {
    const result = await simulateRequest(catalogs.pack, request(), options);
    expect(result).toMatchObject({ ok: false, refusal: { code: 'invalid_node_type' } });
  });
});
