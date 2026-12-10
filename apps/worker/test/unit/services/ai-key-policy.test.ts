import { describe, expect, it } from 'vitest';
import type { AiProvider } from '@relay/engine';
import { createAiKeyPolicy } from '../../../src/services/ai-key-policy.js';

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
