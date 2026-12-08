import { describe, expect, it } from 'vitest';
import type { ResolvedFlag } from '@relay/contract';
import { intakeHoldRefusal } from '../../../src/lib/intake-hold-check.js';

const flag = (value: boolean): ResolvedFlag[] => [
  { name: 'RELAY_INTAKE_HOLD', value, source: 'env', graded: 'forced_off', description: '' },
];
const holds = (exist: boolean) => {
  let asked = 0;
  return {
    repo: {
      anyExist: () => {
        asked += 1;
        return Promise.resolve(exist);
      },
    },
    asked: () => asked,
  };
};

describe('intake hold startup check (REQ-385)', () => {
  it('REQ-385: production with the flag off refuses to start while holds exist', async () => {
    const h = holds(true);
    expect(await intakeHoldRefusal('production', flag(false), h.repo)).toMatch(
      /RELAY_INTAKE_HOLD is off but intake holds/,
    );
  });

  it('REQ-385: no holds, the flag on, or the graded profile start as usual', async () => {
    expect(await intakeHoldRefusal('production', flag(false), holds(false).repo)).toBeNull();
    const on = holds(true);
    expect(await intakeHoldRefusal('production', flag(true), on.repo)).toBeNull();
    expect(on.asked()).toBe(0);
    const graded = holds(true);
    expect(await intakeHoldRefusal('graded', [], graded.repo)).toBeNull();
    expect(graded.asked()).toBe(0);
  });
});
