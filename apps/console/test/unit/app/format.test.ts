import { describe, expect, it } from 'vitest';
import { dollarsFromMicros, plural } from '../../../src/app/format.js';

describe('format helpers', () => {
  it('REQ-795: plural adds an s by default and takes an irregular form', () => {
    expect(plural(1, 'run')).toBe('1 run');
    expect(plural(0, 'run')).toBe('0 runs');
    expect(plural(2, 'dead letter')).toBe('2 dead letters');
    expect(plural(1, 'time', 'times')).toBe('1 time');
    expect(plural(3, 'step', 'steps')).toBe('3 steps');
    expect(plural(2, 'reply', 'replies')).toBe('2 replies');
  });

  it('REQ-795: dollarsFromMicros splits exact micros without floating point', () => {
    expect(dollarsFromMicros('0')).toEqual({ whole: '0', fraction: '000000' });
    expect(dollarsFromMicros('1500000')).toEqual({ whole: '1', fraction: '500000' });
    expect(dollarsFromMicros('000042')).toEqual({ whole: '0', fraction: '000042' });
    expect(dollarsFromMicros('123456789012345678')).toEqual({
      whole: '123456789012',
      fraction: '345678',
    });
  });
});
