import { describe, expect, it } from 'vitest';
import { FAILURE_OUTPUT_MAX_BYTES } from '@relay/db';
import {
  UNDO_INPUT_MAX_BYTES,
  UNDO_OUTPUT_MAX_BYTES,
  UNDO_OUTPUTS_MAX_BYTES,
  undoContext,
} from '../../../src/services/undo-context.js';

describe('undo context for a failure handler (REQ-583)', () => {
  it('REQ-583: the per-output cap is the one the run repository applies before reading', () => {
    expect(UNDO_OUTPUT_MAX_BYTES).toBe(FAILURE_OUTPUT_MAX_BYTES);
  });

  it('REQ-583: lists every node that succeeded with its latest step and output, and the run input', () => {
    const ctx = undoContext({ amount: 250 }, [
      { nodeId: 'charge', stepSeq: 1, output: { body: { id: 'ch_1' } } },
      { nodeId: 'ship', stepSeq: 3, output: { body: { id: 'sh_9' } } },
    ]);
    expect(ctx).toEqual({
      input: { amount: 250 },
      succeeded_nodes: ['charge', 'ship'],
      steps: {
        charge: { step_seq: 1, output: { body: { id: 'ch_1' } } },
        ship: { step_seq: 3, output: { body: { id: 'sh_9' } } },
      },
    });
  });

  it('REQ-583: an output too big, or past the total, is marked omitted but its node still counts', () => {
    const big = 'x'.repeat(UNDO_OUTPUT_MAX_BYTES);
    const chunk = 'y'.repeat(UNDO_OUTPUT_MAX_BYTES - 100);
    const many = Array.from(
      { length: Math.ceil(UNDO_OUTPUTS_MAX_BYTES / chunk.length) + 1 },
      (_, i) => ({
        nodeId: `n${String(i).padStart(2, '0')}`,
        stepSeq: i + 2,
        output: chunk,
      }),
    );
    const ctx = undoContext({}, [{ nodeId: 'huge', stepSeq: 1, output: big }, ...many]);
    expect(ctx.steps['huge']).toEqual({ step_seq: 1, output_omitted: true });
    expect(ctx.succeeded_nodes).toHaveLength(many.length + 1);
    const carried = Object.values(ctx.steps).filter((s) => s.output !== undefined);
    const omitted = Object.values(ctx.steps).filter((s) => s.output_omitted === true);
    expect(carried.length).toBeGreaterThan(0);
    expect(omitted.length).toBeGreaterThan(1);
    expect(JSON.stringify(carried).length).toBeLessThanOrEqual(UNDO_OUTPUTS_MAX_BYTES + 1_000);
  });

  it('REQ-583: an output the database already left out stays omitted, and a non-object input is omitted', () => {
    const ctx = undoContext(null, [
      { nodeId: 'big', stepSeq: 4, output: null, outputOmitted: true },
    ]);
    expect(ctx).toEqual({
      input: {},
      input_omitted: true,
      succeeded_nodes: ['big'],
      steps: { big: { step_seq: 4, output_omitted: true } },
    });
  });

  it('REQ-583: an input too big goes as an empty object marked omitted', () => {
    const ctx = undoContext({ blob: 'z'.repeat(UNDO_INPUT_MAX_BYTES) }, []);
    expect(ctx).toEqual({ input: {}, input_omitted: true, succeeded_nodes: [], steps: {} });
  });

  it('REQ-583: a node id such as __proto__ stays an ordinary key', () => {
    const ctx = undoContext({}, [{ nodeId: '__proto__', stepSeq: 1, output: { a: 1 } }]);
    expect(Object.getOwnPropertyDescriptor(ctx.steps, '__proto__')?.value).toEqual({
      step_seq: 1,
      output: { a: 1 },
    });
    expect(Object.getPrototypeOf(ctx.steps)).toBe(Object.prototype);
  });
});
