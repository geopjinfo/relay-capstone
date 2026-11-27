import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { PingOutcome } from '@relay/db';
import { createReadinessService } from '../../../src/services/readiness-service.js';

const log = pino({ level: 'silent' });

describe('readiness service', () => {
  it('REQ-069: ready when the database answers, database_unavailable when it does not', async () => {
    let outcome: PingOutcome = { ok: true };
    const svc = createReadinessService({
      state: { draining: false },
      ping: () => Promise.resolve(outcome),
    });
    expect(await svc.check(log)).toEqual({ ok: true, value: 'ready' });
    for (const failed of [
      { ok: false, reason: 'timeout' },
      { ok: false, reason: 'error', cause: new Error('ECONNREFUSED') },
    ] as const) {
      outcome = failed;
      const res = await svc.check(log);
      expect(res.ok ? null : res.error.code).toBe('database_unavailable');
    }
  });

  it('REQ-073: draining wins and skips the database', async () => {
    let pinged = 0;
    const svc = createReadinessService({
      state: { draining: true },
      ping: () => {
        pinged += 1;
        return Promise.resolve({ ok: true });
      },
    });
    const res = await svc.check(log);
    expect(res.ok ? null : res.error.code).toBe('draining');
    expect(pinged).toBe(0);
  });
});

describe('readiness single flight', () => {
  it('REQ-069: concurrent checks share one ping', async () => {
    let pings = 0;
    let answer: () => void = () => undefined;
    const svc = createReadinessService({
      state: { draining: false },
      ping: () => {
        pings += 1;
        if (pings > 1) return Promise.resolve({ ok: true });
        return new Promise((resolve) => {
          answer = () => {
            resolve({ ok: true });
          };
        });
      },
    });
    const checks = Promise.all([svc.check(log), svc.check(log), svc.check(log)]);
    await vi.waitFor(() => {
      expect(pings).toBe(1);
    });
    answer();
    expect((await checks).every((r) => r.ok)).toBe(true);
    expect(pings).toBe(1);
    await svc.check(log);
    expect(pings).toBe(2);
  });
});
