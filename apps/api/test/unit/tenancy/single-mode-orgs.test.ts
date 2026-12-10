import { describe, expect, it, vi } from 'vitest';
import {
  deferOrgCheck,
  isConnectionError,
  type OrgCheckOutcome,
  singleModeOrgsRefusal,
} from '../../../src/tenancy/single-mode-orgs.js';

const orgs = (n: number) => {
  let asked = 0;
  return {
    repo: {
      orgCount: () => {
        asked += 1;
        return Promise.resolve(n);
      },
    },
    asked: () => asked,
  };
};

describe('single mode org check (REQ-783)', () => {
  it('REQ-783: single mode refuses to start once a second org exists and names the fix', async () => {
    const reason = await singleModeOrgsRefusal('single', orgs(2).repo);
    expect(reason).toMatch(/RELAY_TENANCY is single but the database holds 2 orgs/);
    expect(reason).toContain('RELAY_TENANCY=multi');
    expect(reason).toContain('RUNBOOK "Switch a single install to multi mode"');
  });

  it('REQ-783: single mode with one org starts, and multi mode never counts', async () => {
    expect(await singleModeOrgsRefusal('single', orgs(1).repo)).toBeNull();
    const many = orgs(5);
    expect(await singleModeOrgsRefusal('multi', many.repo)).toBeNull();
    expect(many.asked()).toBe(0);
  });
});

describe('org check without a database (REQ-783, REQ-091)', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
    code: 'ECONNREFUSED',
  });

  it('REQ-783: a refused connection is retried, not reported; a SQLSTATE error is reported', () => {
    expect(isConnectionError(refused)).toBe(true);
    expect(isConnectionError(Object.assign(new Error('x'), { code: '08006' }))).toBe(true);
    expect(isConnectionError(new Error('no code'))).toBe(true);
    expect(isConnectionError(Object.assign(new Error('x'), { code: '42883' }))).toBe(false);
    expect(isConnectionError(Object.assign(new Error('x'), { code: '42501' }))).toBe(false);
  });

  it('REQ-783: the deferred check retries until the database answers, then refuses a second org once', async () => {
    vi.useFakeTimers();
    try {
      const answers: (() => Promise<string | null>)[] = [
        () => Promise.reject(refused),
        () => Promise.reject(refused),
        () => Promise.resolve('two orgs'),
      ];
      let calls = 0;
      const outcomes: OrgCheckOutcome[] = [];
      deferOrgCheck(
        () => (answers[calls++] ?? (() => Promise.resolve(null)))(),
        (o) => outcomes.push(o),
        1_000,
      );
      expect(calls).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toBe(1);
      expect(outcomes).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls).toBe(3);
      expect(outcomes).toEqual([{ refusal: 'two orgs' }]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-783: a missing function or a denied login ends the retries with the error', async () => {
    vi.useFakeTimers();
    try {
      const denied = Object.assign(new Error('permission denied'), { code: '42501' });
      const outcomes: OrgCheckOutcome[] = [];
      deferOrgCheck(
        () => Promise.reject(denied),
        (o) => outcomes.push(o),
        1_000,
      );
      await vi.advanceTimersByTimeAsync(3_000);
      expect(outcomes).toEqual([{ err: denied }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-783: stopping the deferred check ends it before it reports', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const stop = deferOrgCheck(
        () => {
          calls += 1;
          return Promise.reject(refused);
        },
        () => undefined,
        1_000,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
