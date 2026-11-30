import { describe, expect, it } from 'vitest';
import {
  canonicalTimeZone,
  checkCron,
  isTimeZone,
  nextFireAfter,
} from '../../../src/schedule/cron.js';

const NY = 'America/New_York';
const at = (iso: string): Date => new Date(iso);
const next = (cron: string, zone: string, after: string): string | undefined =>
  nextFireAfter(cron, zone, at(after))?.toISOString();

/** Every occurrence from `after` up to `until`, in order. */
function occurrences(cron: string, zone: string, after: string, until: string): string[] {
  const out: string[] = [];
  let cursor = at(after);
  for (;;) {
    const n = nextFireAfter(cron, zone, cursor);
    if (n === null || n > at(until)) return out;
    out.push(n.toISOString());
    cursor = n;
  }
}

describe('schedule cron (REQ-233, D-325)', () => {
  it('REQ-233: reads the cron as wall-clock time in its IANA zone', () => {
    // 09:00 in New York is 14:00 UTC in winter and 13:00 UTC in summer.
    expect(next('0 9 * * *', NY, '2026-01-15T00:00:00Z')).toBe('2026-01-15T14:00:00.000Z');
    expect(next('0 9 * * *', NY, '2026-07-15T00:00:00Z')).toBe('2026-07-15T13:00:00.000Z');
    expect(next('0 9 * * *', 'UTC', '2026-07-15T00:00:00Z')).toBe('2026-07-15T09:00:00.000Z');
    expect(next('0 9 * * *', 'Asia/Kolkata', '2026-07-15T00:00:00Z')).toBe(
      '2026-07-15T03:30:00.000Z',
    );
  });

  it('REQ-233: the occurrence is strictly after the given instant', () => {
    expect(next('*/5 * * * *', 'UTC', '2026-03-01T10:05:00Z')).toBe('2026-03-01T10:10:00.000Z');
    expect(next('*/5 * * * *', 'UTC', '2026-03-01T10:04:59.999Z')).toBe('2026-03-01T10:05:00.000Z');
  });

  it('REQ-233: a fixed time inside the spring-forward gap fires once, at the first valid instant after it', () => {
    // 2026-03-08 in New York: 02:00 EST jumps to 03:00 EDT, so 02:30 never happens.
    expect(occurrences('30 2 * * *', NY, '2026-03-06T12:00:00Z', '2026-03-09T12:00:00Z')).toEqual([
      '2026-03-07T07:30:00.000Z', // 02:30 EST
      '2026-03-08T07:00:00.000Z', // 03:00 EDT, the first instant after the gap
      '2026-03-09T06:30:00.000Z', // 02:30 EDT
    ]);
  });

  it('REQ-233: a fixed time inside the fall-back repeat fires once, at its first occurrence', () => {
    // 2026-11-01 in New York: 02:00 EDT falls back to 01:00 EST, so 01:30 happens twice.
    expect(occurrences('30 1 * * *', NY, '2026-10-31T12:00:00Z', '2026-11-02T12:00:00Z')).toEqual([
      '2026-11-01T05:30:00.000Z', // 01:30 EDT; the 01:30 EST repeat an hour later is not fired
      '2026-11-02T06:30:00.000Z',
    ]);
  });

  it('REQ-233: a step cron follows real elapsed time straight through both changes', () => {
    const gap = occurrences('*/30 * * * *', NY, '2026-03-08T06:00:00Z', '2026-03-08T08:00:00Z');
    expect(gap).toEqual([
      '2026-03-08T06:30:00.000Z',
      '2026-03-08T07:00:00.000Z', // 01:30 EST then 03:00 EDT: still 30 minutes apart
      '2026-03-08T07:30:00.000Z',
      '2026-03-08T08:00:00.000Z',
    ]);
    const repeat = occurrences('*/30 * * * *', NY, '2026-11-01T05:00:00Z', '2026-11-01T07:00:00Z');
    expect(repeat).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T06:00:00.000Z', // 01:00 EST, the repeated hour, still fires
      '2026-11-01T06:30:00.000Z',
      '2026-11-01T07:00:00.000Z',
    ]);
  });

  it('REQ-233: day of month and day of week together match either one (Vixie)', () => {
    // The 13th, or any Friday: 2026-03-06 is a Friday, the 13th is also a Friday.
    expect(
      occurrences('0 0 13 * 5', 'UTC', '2026-03-01T00:00:00Z', '2026-03-21T00:00:00Z'),
    ).toEqual(['2026-03-06T00:00:00.000Z', '2026-03-13T00:00:00.000Z', '2026-03-20T00:00:00.000Z']);
  });

  it('REQ-233: checkCron names the field at fault, and accepts a good pair', () => {
    expect(checkCron('0 9 * * MON', NY)).toBeNull();
    expect(checkCron('*/5 * * * *', 'UTC')).toBeNull();
    expect(checkCron('0 9 * *', 'UTC')).toMatchObject({ field: 'cron' });
    expect(checkCron('0 9 * * * *', 'UTC')).toMatchObject({ field: 'cron' });
    const minute = checkCron('61 9 * * *', 'UTC');
    expect(minute?.field).toBe('cron');
    expect(minute?.message).toContain('minute');
    expect(checkCron('0 9 * * *', 'Mars/Olympus')).toMatchObject({ field: 'timezone' });
    expect(checkCron('0 9 * * *', ' UTC')).toMatchObject({ field: 'timezone' });
  });

  it('REQ-233: isTimeZone knows IANA zones and UTC, and nothing else', () => {
    expect([NY, 'UTC', 'Europe/Berlin', 'Asia/Kolkata'].every(isTimeZone)).toBe(true);
    expect(['', 'EST5EDT ', 'Nowhere/City', 'not a zone'].some(isTimeZone)).toBe(false);
    // A zone in any case is stored under its canonical IANA name.
    expect(canonicalTimeZone('america/new_york')).toBe(NY);
    expect(canonicalTimeZone('Europe/Berlin')).toBe('Europe/Berlin');
  });
});
