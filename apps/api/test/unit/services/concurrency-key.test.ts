import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { jobConcurrency } from '../../../src/services/concurrency-key.js';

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
