import { describe, expect, it } from 'vitest';
import { createWindowLimiter } from '../../../src/lib/hourly-limiter.js';

describe('window limiter (REQ-653)', () => {
  it('REQ-653: counts every key, refuses when any is full, and counts nothing on a refusal', () => {
    let at = 0;
    const l = createWindowLimiter({ limit: 2, windowMs: 60_000, now: () => at });
    expect(l.take(['v1', 'a1'])).toEqual({ ok: true });
    expect(l.take(['v2', 'a1'])).toEqual({ ok: true });
    // a1 is full, so v3 is refused and its count stays at zero.
    at = 10_000;
    expect(l.take(['v3', 'a1'])).toEqual({ ok: false, retryAfterSeconds: 50 });
    expect(l.take(['v3', 'a2'])).toEqual({ ok: true });
    expect(l.take(['v3', 'a2'])).toEqual({ ok: true });
    expect(l.take(['v3', 'a3']).ok).toBe(false);
  });

  it('REQ-653: a window reopens once it has passed', () => {
    let at = 0;
    const l = createWindowLimiter({ limit: 1, windowMs: 1_000, now: () => at });
    expect(l.take(['v']).ok).toBe(true);
    expect(l.take(['v']).ok).toBe(false);
    at = 1_000;
    expect(l.take(['v']).ok).toBe(true);
  });

  it('REQ-653: keeps at most maxKeys windows, dropping the oldest', () => {
    const l = createWindowLimiter({ limit: 1, windowMs: 60_000, maxKeys: 2, now: () => 0 });
    expect(l.take(['a']).ok).toBe(true);
    expect(l.take(['b']).ok).toBe(true);
    expect(l.take(['c']).ok).toBe(true);
    // a was dropped, so it counts from zero again; c is still full.
    expect(l.take(['a']).ok).toBe(true);
    expect(l.take(['c']).ok).toBe(false);
  });
});
