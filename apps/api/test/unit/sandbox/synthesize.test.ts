import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadCatalog } from '@relay/engine';
import { simulate } from '../../../src/sandbox/simulator.js';
import { synthesize } from '../../../src/sandbox/synthesize.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);

/** Whether the engine's own AI step accepts the synthesized answer: its Ajv check is the judge. */
async function aiStepAccepts(schema: unknown): Promise<boolean> {
  const events = await simulate(catalog, {
    definition: {
      id: 'wf_synth',
      name: 'synth',
      trigger: { type: 'manual' },
      entry: 'ai',
      limits: { max_steps: 2, timeout_seconds: 60, max_ai_tokens: 10_000 },
      nodes: [
        {
          id: 'ai',
          type: 'ai',
          params: {
            prompt: 'p',
            output_schema: { type: 'object', properties: { v: schema }, required: ['v'] },
          },
          next: null,
        },
      ],
    },
    triggerBody: {},
  });
  const last = events.at(-1);
  return last?.type === 'end' && last.status === 'succeeded';
}

const SCHEMAS: Record<string, unknown> = {
  enum: { type: 'string', enum: ['b', 'a'] },
  const: { const: 7 },
  bounded_string: { type: 'string', minLength: 12, maxLength: 20 },
  short_string: { type: 'string', maxLength: 3 },
  integer: { type: 'integer', minimum: 2.5 },
  exclusive: { type: 'number', exclusiveMinimum: 10 },
  nullable: { type: ['null', 'boolean'] },
  array: { type: 'array', minItems: 2, items: { type: 'integer', minimum: 1 } },
  closed_object: {
    type: 'object',
    properties: {
      category: { type: 'string', enum: ['refund_request', 'question'] },
      tags: { type: 'array', items: { type: 'string' } },
      optional: { type: 'string' },
    },
    required: ['category', 'tags'],
    additionalProperties: false,
  },
  one_of: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'number' }] },
};

describe('synthesize (REQ-333)', () => {
  it.each(Object.entries(SCHEMAS))(
    'REQ-333: the synthesized value for %s passes the schema',
    async (_name, schema) => {
      expect(await aiStepAccepts(schema)).toBe(true);
    },
  );

  it('REQ-333: a schema it cannot meet still gets an answer, and the AI step fails it', async () => {
    expect(await aiStepAccepts({ type: 'string', pattern: '^z+$' })).toBe(false);
  });

  it('REQ-333: picks the first enum value, so a branch takes its first declared path', () => {
    expect(synthesize(SCHEMAS['enum'])).toBe('b');
    expect(synthesize(SCHEMAS['closed_object'])).toEqual({ category: 'refund_request', tags: [] });
  });

  it('REQ-333: stops at a deep or self-referencing schema instead of recursing forever', () => {
    const deep: Record<string, unknown> = { type: 'object', required: ['x'], properties: {} };
    let cur = deep;
    for (let i = 0; i < 100; i += 1) {
      const next: Record<string, unknown> = { type: 'object', required: ['x'], properties: {} };
      cur['properties'] = { x: next };
      cur = next;
    }
    expect(() => synthesize(deep)).not.toThrow();
  });

  it('REQ-333: nested minItems and a huge minLength stay small instead of stalling the api', () => {
    let nested: Record<string, unknown> = { type: 'integer' };
    for (let i = 0; i < 5; i += 1) nested = { type: 'array', minItems: 100, items: nested };
    const started = Date.now();
    expect(JSON.stringify(synthesize(nested)).length).toBeLessThan(200_000);
    expect(synthesize({ type: 'string', minLength: 2_147_483_647 })).toBe('example');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('REQ-333: many long strings share one character budget', () => {
    const schema = {
      type: 'array',
      minItems: 100,
      items: { type: 'array', minItems: 100, items: { type: 'string', minLength: 10_000 } },
    };
    expect(JSON.stringify(synthesize(schema)).length).toBeLessThan(2_000_000);
  });
});
