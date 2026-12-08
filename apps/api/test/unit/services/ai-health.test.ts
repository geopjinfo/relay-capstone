import { describe, expect, it } from 'vitest';
import { parseDefinition } from '@relay/engine';
import { aiHealthNodes, aiNodeShapes, nearestRank } from '../../../src/services/ai-health.js';

// REQ-376, D-1811: the pure half of the AI step health read.

describe('ai step health', () => {
  it('REQ-376: nearest rank picks a recorded value, never an interpolated one', () => {
    expect(nearestRank([7], 0.5)).toBe(7);
    expect(nearestRank([1, 2, 3, 4], 0.5)).toBe(2);
    expect(nearestRank([1, 2, 3, 4], 0.95)).toBe(4);
    expect(() => nearestRank([], 0.5)).toThrow(RangeError);
  });

  it('REQ-376: enum fields keep schema order as JSON text, once each, and skip fields without one', () => {
    const def = parseDefinition({
      id: 'wf_x',
      name: 'x',
      trigger: { type: 'manual' },
      entry: 'pick',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 1000 },
      nodes: [
        {
          id: 'pick',
          type: 'ai',
          params: {
            prompt: 'p',
            output_schema: {
              type: 'object',
              properties: {
                level: { enum: [1, '1', 1] },
                note: { type: 'string' },
                ok: { enum: [true, false] },
              },
            },
          },
          next: 'say',
        },
        { id: 'say', type: 'notify', params: { channel: 'ops', message: 'm' } },
      ],
    });
    if (!def.ok) throw new Error(JSON.stringify(def.issues));
    expect(aiNodeShapes(def.definition)).toEqual([
      {
        nodeId: 'pick',
        enums: [
          { field: 'level', values: ['1', '"1"'] },
          { field: 'ok', values: ['true', 'false'] },
        ],
      },
    ]);
  });

  it('REQ-376: an output without the field or outside the enum counts as other', () => {
    const [row] = aiHealthNodes(
      [{ nodeId: 'pick', enums: [{ field: 'level', values: ['1', '"1"'] }] }],
      [
        {
          nodeId: 'pick',
          status: 'succeeded',
          errorCode: null,
          repaired: false,
          tokens: 3,
          fields: { level: 1 },
        },
        {
          nodeId: 'pick',
          status: 'succeeded',
          errorCode: null,
          repaired: false,
          tokens: null,
          fields: { level: 2 },
        },
        {
          nodeId: 'pick',
          status: 'succeeded',
          errorCode: null,
          repaired: true,
          tokens: null,
          fields: null,
        },
        {
          nodeId: 'pick',
          status: 'failed',
          errorCode: null,
          repaired: false,
          tokens: 9,
          fields: null,
        },
      ],
    );
    expect(row).toMatchObject({
      steps: 4,
      passed: 2,
      repaired: 1,
      other_failed: 1,
      tokens: { p50: 3, p95: 9 },
    });
    expect(row?.enums).toEqual([
      {
        field: 'level',
        values: [
          { value: '1', count: 1 },
          { value: '"1"', count: 0 },
        ],
        other: 2,
      },
    ]);
  });
});
