import { describe, expect, it } from 'vitest';
import * as contract from '@relay/contract';
import * as engine from '@relay/engine';

// The contract answers 400 on create; the engine's parse guards publish. Both must agree.
describe('usage size caps (REQ-620, D-360)', () => {
  it('REQ-620: the contract and engine caps are the same numbers', () => {
    expect(contract.INPUT_SCHEMA_MAX_BYTES).toBe(engine.INPUT_SCHEMA_MAX_BYTES);
    expect(contract.USAGE_EXAMPLE_MAX_BYTES).toBe(engine.USAGE_EXAMPLE_MAX_BYTES);
    expect(contract.USAGE_JSON_MAX_DEPTH).toBe(engine.USAGE_JSON_MAX_DEPTH);
  });

  it('REQ-620: an example nested past the depth cap is a 400 shape error, inside the byte cap', () => {
    const nested = (levels: number): unknown => {
      let v: unknown = 1;
      for (let i = 0; i < levels; i += 1) v = [v];
      return v;
    };
    const usage = (levels: number) => ({
      when_to_use: 'x',
      input_schema: { type: 'object' },
      examples: [{ name: 'deep', input: { a: nested(levels) } }],
    });
    const cap = contract.USAGE_JSON_MAX_DEPTH;
    expect(contract.WorkflowUsage.safeParse(usage(cap - 1)).success).toBe(true);
    expect(contract.WorkflowUsage.safeParse(usage(cap)).success).toBe(false);
    expect(contract.WorkflowUsage.safeParse(usage(8_000)).success).toBe(false);
    for (const levels of [0, 1, cap - 1, cap, 8_000]) {
      const v = { a: nested(levels) };
      expect(contract.jsonDepthWithin(v, cap)).toBe(engine.jsonDepthWithin(v, cap));
    }
  });

  it('REQ-620: the contract accepts and refuses at the same byte as the engine', () => {
    const example = (bytes: number) => ({
      when_to_use: 'x',
      input_schema: { type: 'object' },
      examples: [{ name: 'e', input: { s: 'é'.repeat((bytes - 8) / 2) } }],
    });
    const cap = contract.USAGE_EXAMPLE_MAX_BYTES;
    expect(contract.WorkflowUsage.safeParse(example(cap)).success).toBe(true);
    expect(contract.WorkflowUsage.safeParse(example(cap + 2)).success).toBe(false);
    expect(engine.jsonBytesUpTo(example(cap).examples[0]?.input, cap)).toBe(cap);
  });

  it('REQ-620: a deeply nested example is refused by the contract without a stack overflow', () => {
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 200_000; i += 1) deep = { a: deep };
    const res = contract.WorkflowUsage.safeParse({
      when_to_use: 'x',
      input_schema: { type: 'object' },
      examples: [{ name: 'deep', input: deep }],
    });
    expect(res.success).toBe(false);
  });
  it('REQ-620: the contract and engine count bytes the same way for every JSON shape', () => {
    const values: unknown[] = [
      {},
      [],
      [[], [{}], 'π', -0, 1e21, 5e-324],
      { a: 1, b: [true, null, 'é', '\u0000\n"\\'], '': { x: '\ud800☃' } },
      Array.from({ length: 50 }, (_, i) => ({ [`k${String(i)}`]: [i, String(i)] })),
    ];
    for (const v of values) {
      const exact = Buffer.byteLength(JSON.stringify(v), 'utf8');
      expect(contract.jsonBytesUpTo(v, 1_000_000)).toBe(exact);
      expect(engine.jsonBytesUpTo(v, 1_000_000)).toBe(exact);
      expect(contract.jsonBytesUpTo(v, 3)).toBe(engine.jsonBytesUpTo(v, 3));
    }
  });
});
