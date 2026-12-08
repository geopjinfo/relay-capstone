import { describe, expect, it } from 'vitest';
import {
  parseArms,
  percentile,
  reclaimsOf,
  summarize,
} from '../../../scripts/takeover-drill-plan.mjs';

describe('takeover drill', () => {
  it('REQ-575: reads lease arms and refuses what the worker would refuse', () => {
    expect(parseArms('20000:5000, 10000:2500')).toEqual([
      { leaseMs: 20_000, heartbeatMs: 5_000 },
      { leaseMs: 10_000, heartbeatMs: 2_500 },
    ]);
    expect(() => parseArms('10000:5000')).toThrow(/below half the lease/);
    expect(() => parseArms('500:100')).toThrow(/at least 1000 ms/);
    expect(() => parseArms('10s:2s')).toThrow(/lease_ms:heartbeat_ms/);
  });

  it('REQ-575: summarizes takeover times against what the lease had left', () => {
    expect(percentile([3, 1, 2, 4], 50)).toBe(2);
    expect(percentile([5], 99)).toBe(5);
    expect(() => percentile([], 50)).toThrow('no values');
    expect(
      summarize([
        { takeoverMs: 9_800, leftMs: 9_500 },
        { takeoverMs: 9_200, leftMs: 9_100 },
        // A lease already past due when the kill landed costs only the poll.
        { takeoverMs: 400, leftMs: -50 },
      ]),
    ).toEqual({ trials: 3, p50Ms: 9_200, maxMs: 9_800, overheadMaxMs: 400 });
  });

  it('REQ-575: counts only reclaims a database-failure hand-back does not explain as lease lapses', () => {
    const rows = [{ reclaim_count: 0 }, { reclaim_count: 1 }, { reclaim_count: 2 }];
    expect(reclaimsOf(rows, { 'run released after a database failure': 1 })).toEqual({
      total: 3,
      handedBack: 1,
      leaseLapsed: 2,
    });
    expect(reclaimsOf(rows.slice(0, 1), {})).toEqual({ total: 0, handedBack: 0, leaseLapsed: 0 });
  });
});
