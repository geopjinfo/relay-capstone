import { describe, expect, it } from 'vitest';
import { clampStep } from '../../../src/components/playback-bar.js';
import {
  announceStep,
  inOrder,
  LIVE_ANNOUNCEMENT,
  stepsThrough,
} from '../../../src/graph/playback.js';

const step = (step_seq: number, node_id: string, status = 'succeeded', type = 'notify') => ({
  step_seq,
  node_id,
  status,
  type,
});

describe('run playback model', () => {
  const steps = [step(3, 'c'), step(1, 'a'), step(2, 'b', 'failed', 'http_request')];

  it('REQ-354: steps are replayed in step_seq order whatever order the run lists them', () => {
    expect(inOrder(steps).map((s) => s.step_seq)).toEqual([1, 2, 3]);
  });

  it('REQ-354: the run as of step N holds steps 1 to N only', () => {
    expect(stepsThrough(steps, 2).map((s) => s.node_id)).toEqual(['a', 'b']);
    expect(stepsThrough(steps, 1).map((s) => s.node_id)).toEqual(['a']);
    expect(stepsThrough(steps, 3)).toHaveLength(3);
  });

  it('REQ-354: a typed step is clamped to the run and a non-number keeps the current step', () => {
    expect(clampStep(0, 3, 2)).toBe(1);
    expect(clampStep(9, 3, 2)).toBe(3);
    expect(clampStep(2.6, 3, 1)).toBe(3);
    expect(clampStep(Number.NaN, 3, 2)).toBe(2);
  });

  it('REQ-354: the announcement names the step, its node, type and status', () => {
    expect(announceStep(inOrder(steps), 2)).toBe('Step 2 of 3: b, http_request, failed');
    expect(LIVE_ANNOUNCEMENT).toBe('Live: showing the whole run');
  });
});
