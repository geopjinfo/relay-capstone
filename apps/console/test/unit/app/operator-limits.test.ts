import {
  OperatorLimitsRequest,
  OperatorSuspendRequest,
  SUPPORT_GRANT_MAX_HOURS,
  SupportGrantRequest,
} from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  draftFrom,
  LIMIT_SPECS,
  parseLimits,
  type LimitKey,
  type LimitsDraft,
} from '../../../src/app/operator-limits.js';
import { hoursProblem, MAX_HOURS } from '../../../src/routes/org/support-access-page.js';
import { REASON_MAX, reasonProblem } from '../../../src/routes/operator/suspend-control.js';

const set = (key: LimitKey, value: string): LimitsDraft => ({ [key]: { mode: 'set', value } });

describe('operator limits override checks (REQ-780)', () => {
  it("REQ-780: the editor's keys are the contract override's keys", () => {
    const shape = OperatorLimitsRequest.shape.limits.unwrap().shape;
    expect(LIMIT_SPECS.map((s) => s.key).sort()).toEqual(Object.keys(shape).sort());
  });

  it('REQ-780: every value the editor accepts the contract accepts, and every one it refuses the contract refuses', () => {
    const values = [
      '0',
      '1',
      '50',
      '3650',
      '3651',
      '-1',
      '1.5',
      'abc',
      ' 7 ',
      '9007199254740991',
      '9007199254740992',
    ];
    for (const { key } of LIMIT_SPECS) {
      for (const value of values) {
        const local = parseLimits(set(key, value));
        const remote = OperatorLimitsRequest.safeParse({ limits: { [key]: Number(value.trim()) } });
        const shape = /^[0-9]+$/.test(value.trim());
        expect(local.ok, `${key}=${value}`).toBe(shape && remote.success);
        if (local.ok)
          expect(OperatorLimitsRequest.parse({ limits: local.limits })).toEqual({
            limits: local.limits,
          });
      }
    }
  });

  it('REQ-780: no limit sends null, the plan sends nothing, and nothing set clears the override', () => {
    expect(parseLimits({ members: { mode: 'none', value: '' } })).toEqual({
      ok: true,
      limits: { members: null },
    });
    expect(parseLimits({ members: { mode: 'plan', value: '9' } })).toEqual({
      ok: true,
      limits: null,
    });
    expect(parseLimits({})).toEqual({ ok: true, limits: null });
    expect(draftFrom({ runs_per_month: 50, members: null, unknown: 3 })).toEqual({
      runs_per_month: { mode: 'set', value: '50' },
      members: { mode: 'none', value: '' },
    });
  });

  it('REQ-780: a suspension reason is checked as the contract checks it', () => {
    for (const reason of [
      '',
      '   ',
      'Abuse',
      'x'.repeat(REASON_MAX),
      `  ${'x'.repeat(REASON_MAX)}  `,
      'x'.repeat(REASON_MAX + 1),
    ]) {
      expect(reasonProblem(reason) === null, JSON.stringify(reason.length)).toBe(
        OperatorSuspendRequest.safeParse({ reason }).success,
      );
    }
  });
});

describe('support access grant checks (REQ-781)', () => {
  it("REQ-781: the grant's hours are the contract's 1 to 168", () => {
    expect(MAX_HOURS).toBe(SUPPORT_GRANT_MAX_HOURS);
    for (const hours of ['0', '1', '24', '168', '169', '1.5', '-2', 'x', '']) {
      expect(hoursProblem(hours) === null, hours).toBe(
        SupportGrantRequest.safeParse({ hours: Number(hours) }).success && hours !== '',
      );
    }
  });
});
