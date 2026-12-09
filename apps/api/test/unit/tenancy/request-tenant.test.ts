import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  currentScope,
  currentTenant,
  runAsTenant,
  setRequestTenant,
  setTenancyMode,
  tenantOrDefault,
  UnscopedError,
  withTenantSlot,
  workspaceOf,
} from '../../../src/tenancy/request-tenant.js';
import { createAccessService } from '../../../src/services/access-service.js';

afterEach(() => {
  setTenancyMode('single');
});

describe('request tenant', () => {
  it('REQ-710: single mode falls back to ws_default outside any tenant, as v2 did', () => {
    expect(currentScope()).toEqual({ workspaceId: 'ws_default' });
    expect(withTenantSlot(() => currentTenant())).toEqual({ workspaceId: 'ws_default' });
  });

  it('REQ-710: a tenant set by the platform hook is what later code in the request reads', async () => {
    const seen = await withTenantSlot(async () => {
      await Promise.resolve();
      setRequestTenant({ workspaceId: 'ws_a' });
      await new Promise((r) => setTimeout(r, 1));
      return currentScope();
    });
    expect(seen).toEqual({ workspaceId: 'ws_a' });
    // Nothing leaks out of the request's context.
    expect(currentScope()).toEqual({ workspaceId: 'ws_default' });
  });

  it('REQ-710: two concurrent requests each keep their own workspace', async () => {
    const one = (ws: string, delay: number) =>
      withTenantSlot(async () => {
        setRequestTenant({ workspaceId: ws });
        await new Promise((r) => setTimeout(r, delay));
        return currentTenant().workspaceId;
      });
    expect(await Promise.all([one('ws_a', 5), one('ws_b', 1)])).toEqual(['ws_a', 'ws_b']);
  });

  it('REQ-712: multi mode refuses work that names no tenant instead of guessing ws_default', () => {
    setTenancyMode('multi');
    expect(() => currentScope()).toThrow(UnscopedError);
    expect(() => withTenantSlot(() => currentScope())).toThrow(UnscopedError);
    expect(runAsTenant({ workspaceId: 'ws_b' }, () => currentScope())).toEqual({
      workspaceId: 'ws_b',
    });
  });

  it('REQ-712: tenantOrDefault gives the request tenant, else ws_default, in either mode', () => {
    setTenancyMode('multi');
    expect(tenantOrDefault()).toEqual({ workspaceId: 'ws_default' });
    expect(
      withTenantSlot(() => {
        setRequestTenant({ workspaceId: 'ws_b' });
        return tenantOrDefault();
      }),
    ).toEqual({ workspaceId: 'ws_b' });
  });

  it('REQ-710: setting a tenant outside a request slot keeps nothing', () => {
    setTenancyMode('multi');
    setRequestTenant({ workspaceId: 'ws_a' });
    expect(() => currentScope()).toThrow(UnscopedError);
  });

  it('REQ-711: no repository factory in the composition root is pinned to DEFAULT_SCOPE', () => {
    const wiring = readFileSync(new URL('../../../src/wiring.ts', import.meta.url), 'utf8');
    expect(wiring).not.toMatch(/\(ex, DEFAULT_SCOPE\)/);
    expect(wiring.match(/\(ex, currentScope\(\)\)/g)?.length).toBeGreaterThan(100);
  });

  it("REQ-711: a service given the current-workspace function reads each request's own workspace", async () => {
    expect(workspaceOf('ws_x')).toBe('ws_x');
    const access = createAccessService({
      uow: { transaction: () => Promise.reject(new Error('unused')) },
      workspaceId: () => currentScope().workspaceId,
    });
    const seen = await Promise.all(
      ['ws_a', 'ws_b'].map((ws) =>
        withTenantSlot(async () => {
          setRequestTenant({ workspaceId: ws });
          await Promise.resolve();
          return access.workspaceId;
        }),
      ),
    );
    expect(seen).toEqual(['ws_a', 'ws_b']);
  });
});
