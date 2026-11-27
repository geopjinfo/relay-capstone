import { describe, expect, it } from 'vitest';
import { deadlockRetryDelayMs } from '@relay/db';

describe('deadlockRetryDelayMs', () => {
  it.each([
    [0, 10],
    [0.5, 30],
    [0.999_999, 50],
  ])('REQ-065: maps random %f to %f ms, inside 10 to 50 ms', (random, ms) => {
    expect(deadlockRetryDelayMs(() => random)).toBeCloseTo(ms, 3);
  });

  it('REQ-065: stays inside 10 to 50 ms with the real random source', () => {
    const samples = Array.from({ length: 1_000 }, () => deadlockRetryDelayMs());
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(10);
    expect(Math.max(...samples)).toBeLessThan(50);
  });
});
