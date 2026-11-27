import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { PingOutcome } from '@relay/db';
import { createReadinessService } from '../../../src/services/readiness-service.js';

const log = pino({ level: 'silent' });

/** A ping that settles only when the test says so, like a query against a slow database. */
function heldPing(): { ping: () => Promise<PingOutcome>; count: () => number; answer: () => void } {
  let pings = 0;
  const waiting: (() => void)[] = [];
  return {
    ping: () => {
      pings += 1;
      return new Promise((resolve) => {
        waiting.push(() => {
          resolve({ ok: true });
        });
      });
    },
    count: () => pings,
    answer: () => {
      for (const done of waiting.splice(0)) done();
    },
  };
}

describe('readiness service', () => {
  it('REQ-069: ready when the database answers, database_unavailable when it does not', async () => {
    let outcome: PingOutcome = { ok: true };
    const svc = createReadinessService({
      state: { draining: false },
      ping: () => Promise.resolve(outcome),
      timeoutMs: 1_000,
    });
    expect(await svc.check(log)).toEqual({ ok: true, value: 'ready' });
    outcome = { ok: false, reason: 'error', cause: new Error('ECONNREFUSED') };
    const res = await svc.check(log);
    expect(res.ok ? null : res.error.code).toBe('database_unavailable');
  });

  it('REQ-069: an answer slower than the deadline is database_unavailable', async () => {
    const held = heldPing();
    const svc = createReadinessService({
      state: { draining: false },
      ping: held.ping,
      timeoutMs: 20,
    });
    const res = await svc.check(log);
    expect(res.ok ? null : res.error.code).toBe('database_unavailable');
    held.answer();
  });

  it('REQ-073: draining wins and skips the database', async () => {
    let pinged = 0;
    const svc = createReadinessService({
      state: { draining: true },
      ping: () => {
        pinged += 1;
        return Promise.resolve({ ok: true });
      },
      timeoutMs: 1_000,
    });
    const res = await svc.check(log);
    expect(res.ok ? null : res.error.code).toBe('draining');
    expect(pinged).toBe(0);
  });
});

describe('readiness single flight', () => {
  it('REQ-069: concurrent checks share one ping', async () => {
    const held = heldPing();
    const svc = createReadinessService({
      state: { draining: false },
      ping: held.ping,
      timeoutMs: 1_000,
    });
    const checks = Promise.all([svc.check(log), svc.check(log), svc.check(log)]);
    await vi.waitFor(() => {
      expect(held.count()).toBe(1);
    });
    held.answer();
    expect((await checks).every((r) => r.ok)).toBe(true);
    const next = svc.check(log);
    held.answer();
    await next;
    expect(held.count()).toBe(2);
  });

  it('REQ-069: probes after a timed-out check reuse the query still running, not a new one', async () => {
    const held = heldPing();
    const svc = createReadinessService({
      state: { draining: false },
      ping: held.ping,
      timeoutMs: 10,
    });
    for (let i = 0; i < 5; i += 1) {
      const res = await svc.check(log);
      expect(res.ok).toBe(false);
    }
    // Every deadline passed while the one query was still out: one connection, not five.
    expect(held.count()).toBe(1);
    held.answer();
    await new Promise((resolve) => setImmediate(resolve));
    // Once the query settles, the next probe starts a fresh one.
    const ready = svc.check(log);
    held.answer();
    expect((await ready).ok).toBe(true);
    expect(held.count()).toBe(2);
  });
});
