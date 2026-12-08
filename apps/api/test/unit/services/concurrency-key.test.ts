import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  jobConcurrency,
  jobQueueRules,
  jobThrottle,
} from '../../../src/services/concurrency-key.js';

describe('jobConcurrency', () => {
  it('REQ-264: a keyed trigger gives the job its key and limit, an unkeyed one nothing', () => {
    const trigger = { concurrency: { key: 'tenant-{{trigger.body.tenant}}', limit: 3 } };
    expect(jobConcurrency(trigger, { tenant: 'a' })).toEqual({ key: 'tenant-a', limit: 3 });
    expect(jobConcurrency({}, { tenant: 'a' })).toBeUndefined();
    // A missing value groups under the empty key, so those runs still share one limit.
    expect(jobConcurrency(trigger, {})).toEqual({ key: '', limit: 3 });
  });

  it('REQ-264: a key past 200 characters is stored as its SHA-256, so long keys still group apart', () => {
    const long = 'x'.repeat(201);
    const trigger = { concurrency: { key: '{{trigger.body.k}}', limit: 1 } };
    const key = jobConcurrency(trigger, { k: long })?.key;
    expect(key).toBe(`sha256:${createHash('sha256').update(long).digest('hex')}`);
    expect(key?.length).toBeLessThanOrEqual(200);
    expect(jobConcurrency(trigger, { k: `${long}y` })?.key).not.toBe(key);
    expect(jobConcurrency(trigger, { k: 'x'.repeat(200) })?.key).toBe('x'.repeat(200));
  });
});

describe('jobThrottle and jobQueueRules', () => {
  const trigger = {
    concurrency: { key: 'c-{{trigger.body.c}}', limit: 2 },
    throttle: { key: 'vendor-{{trigger.body.v}}', limit: 10, period_seconds: 60 },
  };

  it('REQ-266: a throttled trigger gives the job its key, limit and period in ms, by the concurrency key rules', () => {
    expect(jobThrottle(trigger, { v: 'stripe' })).toEqual({
      key: 'vendor-stripe',
      limit: 10,
      periodMs: 60_000,
    });
    expect(jobThrottle({}, { v: 'stripe' })).toBeUndefined();
    expect(jobThrottle(trigger, {})).toEqual({ key: '', limit: 10, periodMs: 60_000 });
    const long = 'y'.repeat(300);
    expect(jobThrottle(trigger, { v: long })?.key).toBe(
      `sha256:${createHash('sha256').update(`vendor-${long}`).digest('hex')}`,
    );
  });

  it('REQ-266: each rule is read only under its own flag', () => {
    const input = { c: 'a', v: 'b' };
    expect(jobQueueRules(trigger, input, {})).toEqual({});
    expect(jobQueueRules(trigger, input, { concurrencyKeys: true })).toEqual({
      concurrency: { key: 'c-a', limit: 2 },
    });
    expect(jobQueueRules(trigger, input, { concurrencyKeys: true, throttleKeys: true })).toEqual({
      concurrency: { key: 'c-a', limit: 2 },
      throttle: { key: 'vendor-b', limit: 10, periodMs: 60_000 },
    });
  });
});
