import { describe, expect, it } from 'vitest';
import {
  batches,
  drillOptions,
  percentile,
  portOption,
  reportRow,
  waitSummary,
  workerClaimEnv,
} from '../../../scripts/noisy-neighbour-plan.mjs';

describe('noisy-neighbour drill plan', () => {
  it('REQ-740: takes nearest-rank percentiles, so a reported wait is one that happened', () => {
    const waits = Array.from({ length: 20 }, (_, i) => (i + 1) * 100);
    expect(percentile(waits, 50)).toBe(1000);
    expect(percentile(waits, 95)).toBe(1900);
    expect(percentile([7], 95)).toBe(7);
    expect(() => percentile([], 50)).toThrow(/no samples/);
    expect(() => percentile(waits, 0)).toThrow(/outside/);
  });

  it('REQ-740: summarises unsorted waits as count, p50, p95 and max in whole milliseconds', () => {
    expect(waitSummary([900.4, 100.6, 500, 300, 700])).toEqual({
      count: 5,
      p50Ms: 500,
      p95Ms: 900,
      maxMs: 900,
    });
  });

  it('REQ-740: covers the flood in batches with a short last one', () => {
    expect(batches(2500, 1000)).toEqual([
      [0, 1000],
      [1000, 1000],
      [2000, 500],
    ]);
    expect(batches(3, 1000)).toEqual([[0, 3]]);
    expect(() => batches(0, 10)).toThrow(/positive/);
  });

  it('REQ-740: defaults to a 10k flood at 1 and 3 workers, B once a second, own workspaces', () => {
    expect(drillOptions({})).toEqual({
      runs: 10_000,
      workers: [1, 3],
      bIntervalMs: 1000,
      batchSize: 1000,
      timeoutMs: 1_800_000,
      ownWorkspaces: true,
      profile: 'graded',
      kill: false,
      fairClaim: null,
    });
    expect(drillOptions({ runs: '40', workers: '2' })).toMatchObject({
      runs: 40,
      workers: [2],
      ownWorkspaces: true,
    });
    expect(() => drillOptions({ runs: '1e4' })).toThrow(/--runs/);
    expect(() => drillOptions({ workers: '1,0' })).toThrow(/--workers/);
    expect(() => drillOptions({ workspaces: 'mine' })).toThrow(/--workspaces/);
  });

  it('REQ-740: accepts --workspaces own now that the worker writes in the job workspace (REQ-714)', () => {
    expect(drillOptions({ workspaces: 'own' })).toMatchObject({ ownWorkspaces: true });
    // E-033's mode stays available, so the baseline can be rerun as it was.
    expect(drillOptions({ workspaces: 'default' })).toMatchObject({ ownWorkspaces: false });
  });

  it('REQ-742: --claim fair runs the workers with the fair claim, with an optional --org-cap', () => {
    const fair = { claim: 'fair', profile: 'production' };
    expect(drillOptions(fair)).toMatchObject({ fairClaim: { orgCap: null } });
    expect(drillOptions({ ...fair, 'org-cap': '2' })).toMatchObject({ fairClaim: { orgCap: 2 } });
    expect(drillOptions({ claim: 'default' })).toMatchObject({ fairClaim: null });
    expect(() => drillOptions({ claim: 'fast' })).toThrow(/--claim/);
    expect(() => drillOptions({ 'org-cap': '2' })).toThrow(/--org-cap needs --claim fair/);
    expect(() => drillOptions({ ...fair, 'org-cap': '0' })).toThrow(/--org-cap/);
    // Both tenants in ws_default share one org, so there is nothing for the fair claim to share.
    expect(() => drillOptions({ ...fair, workspaces: 'default' })).toThrow(
      /--claim fair needs --workspaces own/,
    );
    // The fair claim is forced off under graded, so a graded fair run would only fail to start.
    expect(() => drillOptions({ claim: 'fair' })).toThrow(
      /--claim fair needs --profile production/,
    );
    expect(() => drillOptions({ profile: 'staging' })).toThrow(/--profile/);
    expect(drillOptions({ ...fair, kill: true })).toMatchObject({ kill: true });
  });

  it('REQ-742: names the profile, the fair claim and its cap in the worker env, and nothing for graded', () => {
    expect(workerClaimEnv({ profile: 'graded', fairClaim: null })).toEqual({});
    expect(workerClaimEnv({ profile: 'production', fairClaim: null })).toEqual({
      RELAY_PROFILE: 'production',
    });
    expect(workerClaimEnv({ profile: 'production', fairClaim: { orgCap: null } })).toEqual({
      RELAY_PROFILE: 'production',
      RELAY_FAIR_CLAIM: 'true',
    });
    expect(workerClaimEnv({ profile: 'production', fairClaim: { orgCap: 3 } })).toEqual({
      RELAY_PROFILE: 'production',
      RELAY_FAIR_CLAIM: 'true',
      RELAY_FAIR_ORG_CAP: '3',
    });
  });

  it('REQ-740: takes the mock world port only as a whole number in 1 to 65535', () => {
    expect(portOption(undefined)).toBe(9219);
    expect(portOption('9300')).toBe(9300);
    expect(() => portOption('abc')).toThrow(/--world-port/);
    expect(() => portOption('0')).toThrow(/--world-port/);
    expect(() => portOption('70000')).toThrow(/--world-port/);
  });

  it('REQ-740: prints one EXPERIMENTS.md row per worker count', () => {
    const row = reportRow({
      workers: 3,
      runs: 10_000,
      b: { count: 60, p50Ms: 31_200, p95Ms: 58_040, maxMs: 61_000 },
      a: { drainMs: 62_500, perSecond: 160 },
    });
    expect(row).toBe('| 3 | 10,000 | 60 | 31.2 s | 58.0 s | 61.0 s | 62.5 s | 160.0 |');
  });
});
