import { describe, expect, it } from 'vitest';
import type { AiProvider } from '@relay/engine';
import { createAiKeyPolicy, withOrgRoutes } from '../../../src/services/ai-key-policy.js';

const mock: AiProvider = {
  complete: () => Promise.reject(new Error('the policy never calls a provider')),
};

function grantsOf(granted: Record<string, boolean>) {
  const asked: string[] = [];
  return {
    asked,
    grants: {
      granted: (workspaceId: string) => {
        asked.push(workspaceId);
        return Promise.resolve(granted[workspaceId] === true);
      },
    },
  };
}

describe('ai key policy (REQ-754)', () => {
  it("REQ-754: a workspace whose org plan grants it runs on the operator's key", async () => {
    const { grants, asked } = grantsOf({ ws_paid: true });
    const policy = createAiKeyPolicy({ grants, mock });
    expect(await policy.choose('ws_paid')).toEqual({ kind: 'operator' });
    expect(asked).toEqual(['ws_paid']);
  });

  it('REQ-754: without the grant a step runs on the tenant mock when the worker has one', async () => {
    const { grants } = grantsOf({});
    const choice = await createAiKeyPolicy({ grants, mock }).choose('ws_free');
    expect(choice).toEqual({ kind: 'mock', provider: mock });
  });

  it('REQ-754: without the grant or a mock the step is refused, permanent ai_key_required, with a reason', async () => {
    const { grants } = grantsOf({});
    const choice = await createAiKeyPolicy({ grants, mock: null }).choose('ws_free');
    expect(choice).toMatchObject({
      kind: 'refused',
      result: { kind: 'failed', class: 'permanent', error: { code: 'ai_key_required' } },
    });
    if (choice.kind !== 'refused') throw new Error('not refused');
    expect(choice.result.error.message).toContain("plan doesn't include the operator's model key");
    // One shared refusal for every step, so no caller may change it for the next.
    expect(Object.isFrozen(choice.result.error)).toBe(true);
  });

  it('REQ-754: a failed plan read throws, so the attempt is retried instead of guessed', async () => {
    const policy = createAiKeyPolicy({
      grants: { granted: () => Promise.reject(new Error('connection reset')) },
      mock,
    });
    await expect(policy.choose('ws_any')).rejects.toThrow('connection reset');
  });
});

describe('per-org model routing (REQ-719 part three)', () => {
  const routeA: AiProvider = { complete: () => Promise.reject(new Error('route a')) };
  const routeB: AiProvider = { complete: () => Promise.reject(new Error('route b')) };
  const routes = new Map([
    ['org_a', routeA],
    ['org_b', routeB],
  ]);

  it("REQ-719: a run in a routed org runs on its org's model, without asking the plan", async () => {
    const { grants, asked } = grantsOf({ ws_a: true });
    let org: string | undefined = 'org_a';
    const policy = withOrgRoutes({
      routes,
      orgOf: () => org,
      next: createAiKeyPolicy({ grants, mock }),
    });
    expect(await policy.choose('ws_a')).toEqual({ kind: 'mock', provider: routeA });
    org = 'org_b';
    expect(await policy.choose('ws_b')).toEqual({ kind: 'mock', provider: routeB });
    expect(asked).toEqual([]);
  });

  it('REQ-719: an unrouted org, or a call outside a lease, gets the policy it had before', async () => {
    const { grants, asked } = grantsOf({ ws_paid: true });
    let org: string | undefined = 'org_c';
    const policy = withOrgRoutes({
      routes,
      orgOf: () => org,
      next: createAiKeyPolicy({ grants, mock }),
    });
    expect(await policy.choose('ws_paid')).toEqual({ kind: 'operator' });
    org = undefined;
    expect(await policy.choose('ws_free')).toEqual({ kind: 'mock', provider: mock });
    expect(asked).toEqual(['ws_paid', 'ws_free']);
  });

  it("REQ-719: with no key policy behind it, an unrouted org runs on the worker's own provider", async () => {
    const policy = withOrgRoutes({ routes, orgOf: () => 'org_c', next: null });
    expect(await policy.choose('ws_c')).toEqual({ kind: 'install' });
  });
});
