import { describe, expect, it } from 'vitest';
import { keyFor } from '../../../src/idempotency/key-for.js';

describe('keyFor', () => {
  it('REQ-009: builds {run_id}:{step_seq} with no attempt number', () => {
    expect(keyFor('run_7f3a', 3)).toBe('run_7f3a:3');
    expect(keyFor('run_7f3a', 12)).toBe('run_7f3a:12');
  });
});
