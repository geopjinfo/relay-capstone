import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { UsageDrift } from '@relay/db';
import {
  createUsageRollupJob,
  USAGE_LOOKBACK_DAYS,
} from '../../../src/services/usage-rollup-service.js';

function setup(now: string, drift: UsageDrift[] = [], fail?: Error) {
  const rolled: string[] = [];
  const checked: string[] = [];
  const logged: { level: string; msg: string; obj: unknown }[] = [];
  const line = z.looseObject({ level: z.number(), msg: z.string() });
  const log = pino(
    { level: 'debug' },
    {
      write: (text: string) => {
        const o = line.parse(JSON.parse(text));
        logged.push({ level: o.level >= 50 ? 'error' : 'other', msg: o.msg, obj: o });
      },
    },
  );
  const job = createUsageRollupJob({
    usage: {
      rollupDay: (day) => {
        if (fail !== undefined) return Promise.reject(fail);
        rolled.push(day);
        return Promise.resolve(1);
      },
      recountDay: (day) => {
        checked.push(day);
        return Promise.resolve(drift);
      },
    },
    now: () => new Date(now),
    everyMs: 60_000,
    log,
  });
  return { job, rolled, checked, logged };
}

describe('usage rollup job (REQ-751)', () => {
  it('REQ-751: a pass rolls up the lookback days through today in UTC, oldest first', async () => {
    const { job, rolled } = setup('2026-12-10T05:00:00Z');
    await job.pass();
    expect(USAGE_LOOKBACK_DAYS).toBe(7);
    expect(rolled).toEqual([
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
    ]);
  });

  it('REQ-751: the recount check reads only a closed day: before 01:00 UTC that is two days back', async () => {
    const early = setup('2026-12-10T00:30:00Z');
    await early.job.pass();
    expect(early.checked).toEqual(['2026-12-08']);
    const late = setup('2026-12-10T01:30:00Z');
    await late.job.pass();
    expect(late.checked).toEqual(['2026-12-09']);
  });

  it('REQ-751: usage the rollup missed is logged as an error; usage retention removed is not', async () => {
    const { job, logged } = setup('2026-12-10T05:00:00Z', [
      { orgId: 'org_b', meter: 'runs', stored: 5, recounted: 7 },
      { orgId: 'org_c', meter: 'steps', stored: 9, recounted: 2 },
    ]);
    const res = await job.pass();
    expect(res).toEqual({ missed: 1, removedAtSource: 1 });
    const errors = logged.filter((l) => l.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.obj).toMatchObject({
      day: '2026-12-09',
      drift: [{ orgId: 'org_b', meter: 'runs', stored: 5, recounted: 7 }],
    });
  });

  it('REQ-751: a failed pass is logged as an error and the timer keeps going', async () => {
    const { job, logged } = setup('2026-12-10T05:00:00Z', [], new Error('db down'));
    await job.tick();
    expect(logged.filter((l) => l.level === 'error').map((l) => l.msg)).toEqual([
      'usage rollup failed',
    ]);
  });

  it('REQ-772: each tick sends the closed days to Stripe after the rollup, even when the rollup failed', async () => {
    const order: string[] = [];
    const job = createUsageRollupJob({
      usage: {
        rollupDay: () => {
          order.push('rollup');
          return Promise.reject(new Error('db down'));
        },
        recountDay: () => Promise.resolve([]),
      },
      reporter: {
        pass: () => {
          order.push('report');
          return Promise.resolve({ sent: 0, failed: 0 });
        },
      },
      everyMs: 60_000,
      log: pino({ level: 'silent' }),
    });
    await job.tick();
    expect(order).toEqual(['rollup', 'report']);
  });
});
