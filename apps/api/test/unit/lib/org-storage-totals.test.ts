import { describe, expect, it } from 'vitest';
import { createMemoryCache } from '../../../src/adapters/memory-cache.js';
import {
  createOrgStorageTotals,
  ORG_STORAGE_FAILED_MS,
  ORG_STORAGE_TTL_MS,
  type OrgStorageTotal,
} from '../../../src/lib/org-storage-totals.js';

function totals(stored: Record<string, number>) {
  let now = 0;
  const reads: string[] = [];
  const clock = () => now;
  const service = createOrgStorageTotals({
    cache: createMemoryCache<OrgStorageTotal>({ now: clock }),
    now: clock,
  });
  return {
    service,
    reads,
    stored,
    read: (orgId: string) => () => {
      reads.push(orgId);
      return Promise.resolve(stored[orgId] ?? 0);
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('org storage totals (REQ-752 part four)', () => {
  it('REQ-752: a miss reads the org once and a hit within the TTL reads nothing', async () => {
    const t = totals({ org_a: 1_000, org_b: 50 });
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(1_000);
    t.stored.org_a = 9_999;
    t.advance(ORG_STORAGE_TTL_MS - 1);
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(1_000);
    // Keyed by org: another org is its own miss.
    expect(await t.service.used('org_b', t.read('org_b'))).toBe(50);
    expect(t.reads).toEqual(['org_a', 'org_b']);
  });

  it('REQ-752: a committed write adds its bytes to the cached total, so the next check sees them', async () => {
    const t = totals({ org_a: 1_000 });
    await t.service.used('org_a', t.read('org_a'));
    t.service.add('org_a', 300);
    t.service.add('org_a', 200);
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(1_500);
    expect(t.reads).toEqual(['org_a']);
  });

  it("REQ-752: adding keeps the entry's expiry, and an org not cached or a shrinking write changes nothing", async () => {
    const t = totals({ org_a: 1_000, org_b: 70 });
    await t.service.used('org_a', t.read('org_a'));
    t.advance(ORG_STORAGE_TTL_MS - 10);
    t.service.add('org_a', 300);
    t.service.add('org_a', -500);
    t.service.add('org_b', 400);
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(1_300);
    // A write never pushes the read back: the total is read again a TTL after the last read.
    t.advance(10);
    t.stored.org_a = 1_250;
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(1_250);
    expect(await t.service.used('org_b', t.read('org_b'))).toBe(70);
    expect(t.reads).toEqual(['org_a', 'org_a', 'org_b']);
  });

  it('REQ-752: invalidate drops only that org, so the next check reads it afresh', async () => {
    const t = totals({ org_a: 1_000, org_b: 70 });
    await t.service.used('org_a', t.read('org_a'));
    await t.service.used('org_b', t.read('org_b'));
    t.stored.org_a = 400;
    t.service.invalidate('org_a');
    t.service.invalidate('org_missing');
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(400);
    expect(await t.service.used('org_b', t.read('org_b'))).toBe(70);
    expect(t.reads).toEqual(['org_a', 'org_b', 'org_a']);
  });

  it('REQ-752: past the 60 s TTL the total is read again', async () => {
    const t = totals({ org_a: 1_000 });
    expect(ORG_STORAGE_TTL_MS).toBe(60_000);
    await t.service.used('org_a', t.read('org_a'));
    t.service.add('org_a', 100);
    t.advance(ORG_STORAGE_TTL_MS);
    t.stored.org_a = 1_050;
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(1_050);
    expect(t.reads).toEqual(['org_a', 'org_a']);
  });

  it('REQ-752: a failed read is answered again for 30 s without a scan, then read afresh', async () => {
    const t = totals({});
    const boom = new Error('timeout');
    let scans = 0;
    const failing = () => {
      scans += 1;
      return Promise.reject(boom);
    };
    await expect(t.service.used('org_a', failing)).rejects.toBe(boom);
    await expect(t.service.used('org_a', failing)).rejects.toBe(boom);
    expect(scans).toBe(1);
    // Another org isn't held back by org_a's failure.
    expect(await t.service.used('org_b', t.read('org_b'))).toBe(0);
    t.advance(ORG_STORAGE_FAILED_MS);
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(0);
    expect(t.reads).toEqual(['org_b', 'org_a']);
  });

  it('REQ-752: concurrent misses for one org share one read', async () => {
    const t = totals({ org_a: 7 });
    const both = await Promise.all([
      t.service.used('org_a', t.read('org_a')),
      t.service.used('org_a', t.read('org_a')),
    ]);
    expect(both).toEqual([7, 7]);
    expect(t.reads).toEqual(['org_a']);
  });

  it('REQ-752: invalidate also clears a remembered failure', async () => {
    const t = totals({});
    await expect(t.service.used('org_a', () => Promise.reject(new Error('x')))).rejects.toThrow();
    t.service.invalidate('org_a');
    expect(await t.service.used('org_a', t.read('org_a'))).toBe(0);
  });
});
