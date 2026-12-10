import { describe, expect, it } from 'vitest';
import { createMemoryCache } from '../../../src/adapters/memory-cache.js';
import {
  apiKeyLimit,
  createOrgRatePlans,
  ORG_RATE_PLAN_TTL_MS,
  type OrgRateLimits,
} from '../../../src/lib/org-rate-plans.js';

function plans(stored: Record<string, { orgId: string; limits: unknown } | null | Error>) {
  let workspace = 'ws_a';
  let now = 0;
  const reads: string[] = [];
  const errors: object[] = [];
  const service = createOrgRatePlans({
    read: () => {
      reads.push(workspace);
      const found = stored[workspace];
      if (found instanceof Error) return Promise.reject(found);
      return Promise.resolve(found ?? null);
    },
    workspaceId: () => workspace,
    defaultRequests: 6_000,
    cache: createMemoryCache<Promise<OrgRateLimits | null>>({ now: () => now }),
    log: { error: (obj) => errors.push(obj) },
  });
  return {
    service,
    reads,
    errors,
    use: (ws: string) => {
      workspace = ws;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('org rate plans (REQ-756)', () => {
  it("REQ-756: the org's limit is its plan's requests_per_window, else the operator's default", async () => {
    const p = plans({
      ws_a: { orgId: 'org_a', limits: { requests_per_window: 50, api_key_requests_per_window: 7 } },
      ws_b: { orgId: 'org_b', limits: { runs_per_month: 10 } },
      ws_c: { orgId: 'org_c', limits: null },
    });
    expect(await p.service.current()).toEqual({
      orgId: 'org_a',
      requests: 50,
      apiKeyRequests: 7,
    });
    p.use('ws_b');
    expect(await p.service.current()).toEqual({
      orgId: 'org_b',
      requests: 6_000,
      apiKeyRequests: null,
    });
    p.use('ws_c');
    expect(await p.service.current()).toEqual({
      orgId: 'org_c',
      requests: 6_000,
      apiKeyRequests: null,
    });
    p.use('ws_gone');
    expect(await p.service.current()).toBeNull();
  });

  it('REQ-756: a malformed plan is logged and held to the default, never read as unlimited', async () => {
    const p = plans({ ws_a: { orgId: 'org_a', limits: { requests_per_window: -1 } } });
    expect(await p.service.current()).toEqual({
      orgId: 'org_a',
      requests: 6_000,
      apiKeyRequests: null,
    });
    expect(p.errors).toEqual([{ org_id: 'org_a' }]);
  });

  it('REQ-756: a plan is read once per workspace for a few seconds, and a failed read is not kept', async () => {
    const p = plans({
      ws_a: { orgId: 'org_a', limits: {} },
      ws_b: new Error('database down'),
    });
    await p.service.current();
    await p.service.current();
    expect(p.reads).toEqual(['ws_a']);
    p.advance(ORG_RATE_PLAN_TTL_MS);
    await p.service.current();
    expect(p.reads).toEqual(['ws_a', 'ws_a']);
    p.use('ws_b');
    await expect(p.service.current()).rejects.toThrow('database down');
    await expect(p.service.current()).rejects.toThrow('database down');
    expect(p.reads).toEqual(['ws_a', 'ws_a', 'ws_b', 'ws_b']);
  });

  it("REQ-756: a key's limit takes the plan's default only where no operator or tenant value is set", () => {
    const plan: OrgRateLimits = { orgId: 'org_a', requests: 100, apiKeyRequests: 30 };
    expect(apiKeyLimit({ value: 600, source: 'default' }, plan)).toBe(30);
    expect(apiKeyLimit({ value: 600, source: 'default' }, { ...plan, apiKeyRequests: null })).toBe(
      600,
    );
    expect(apiKeyLimit({ value: 600, source: 'default' }, null)).toBe(600);
    for (const source of ['env', 'org', 'workspace']) {
      expect(apiKeyLimit({ value: 90, source }, plan)).toBe(90);
    }
  });
});
