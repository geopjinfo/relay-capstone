import { describe, expect, it } from 'vitest';
import {
  fillColumns,
  niceMax,
  overviewFrom,
  overviewSearch,
  toOverviewRange,
} from '../../../src/app/overview-range.js';

const NOW = Date.parse('2026-12-01T12:30:00.000Z');
const zero = {
  queued: 0,
  running: 0,
  waiting_approval: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
};

describe('overview ranges (REQ-248)', () => {
  it('REQ-248: each range starts at its first whole UTC bucket so the last one holds now', () => {
    expect(overviewFrom('24h', NOW)).toBe('2026-11-30T13:00:00.000Z');
    expect(overviewFrom('7d', NOW)).toBe('2026-11-25T00:00:00.000Z');
    expect(overviewFrom('30d', NOW)).toBe('2026-11-02T00:00:00.000Z');
    // On a bucket's first millisecond, that bucket is the last one.
    expect(overviewFrom('24h', Date.parse('2026-12-01T12:00:00.000Z'))).toBe(
      '2026-11-30T13:00:00.000Z',
    );
  });

  it('REQ-248: an unknown or missing range is 24 hours, which the URL leaves out', () => {
    expect(toOverviewRange('7d')).toBe('7d');
    expect(toOverviewRange('30d')).toBe('30d');
    expect(toOverviewRange(undefined)).toBe('24h');
    expect(toOverviewRange('1h')).toBe('24h');
    expect(toOverviewRange('__proto__')).toBe('24h');
    expect(overviewSearch('24h')).toEqual({ range: undefined });
    expect(overviewSearch('7d')).toEqual({ range: '7d' });
  });

  it('REQ-248: empty buckets are filled with zeros, one column per bucket, oldest first', () => {
    const columns = fillColumns(
      [
        { start: '2026-11-30T13:00:00Z', by_status: { ...zero, succeeded: 2, failed: 1 } },
        { start: '2026-12-01T12:00:00.000Z', by_status: { ...zero, running: 4 } },
      ],
      '2026-11-30T13:00:00.000Z',
      NOW,
      'hour',
    );
    expect(columns).toHaveLength(24);
    expect(columns[0]).toEqual({
      start: Date.parse('2026-11-30T13:00:00Z'),
      by_status: { ...zero, succeeded: 2, failed: 1 },
      total: 3,
    });
    expect(columns[1]?.total).toBe(0);
    expect(columns[23]?.total).toBe(4);
  });

  it('REQ-248: a bucket outside the window is dropped rather than drawn off the axis', () => {
    const columns = fillColumns(
      [
        { start: '2026-11-24T00:00:00.000Z', by_status: { ...zero, failed: 9 } },
        { start: '2026-12-02T00:00:00.000Z', by_status: { ...zero, failed: 9 } },
      ],
      '2026-11-25T00:00:00.000Z',
      NOW,
      'day',
    );
    expect(columns).toHaveLength(7);
    expect(columns.every((c) => c.total === 0)).toBe(true);
  });

  it('REQ-248: the y-axis top is the next 1, 2 or 5 times a power of ten', () => {
    expect([0, 1, 2, 3, 7, 10, 11, 24, 51, 199, 1001].map(niceMax)).toEqual([
      1, 1, 2, 5, 10, 10, 20, 50, 100, 200, 2000,
    ]);
  });
});
