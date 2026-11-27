import { describe, expect, it } from 'vitest';
import { approvalExecutor } from '../../../src/executors/approval.js';
import { conditionExecutor } from '../../../src/executors/condition.js';
import { delayExecutor } from '../../../src/executors/delay.js';
import { sensitiveNodeTypes } from '../../../src/gate/gate.js';
import { catalog, plannedNode } from '../../support/plan.js';

const ctx = { attempt: 1, signal: new AbortController().signal };

describe('executor objects', () => {
  it('REQ-010: the deterministic executors carry their node type and return the pure function result', async () => {
    expect(approvalExecutor.type).toBe('approval');
    await expect(
      approvalExecutor.execute(
        plannedNode({ type: 'approval', params: { message: 'ok?' }, next: null }),
        ctx,
      ),
    ).resolves.toEqual({ kind: 'wait_approval', message: 'ok?' });
    expect(delayExecutor.type).toBe('delay');
    await expect(
      delayExecutor.execute(
        plannedNode({ type: 'delay', params: { seconds: 2 }, next: null }),
        ctx,
      ),
    ).resolves.toEqual({ kind: 'wait_until', delayMs: 2000 });
    expect(conditionExecutor.type).toBe('condition');
    await expect(
      conditionExecutor.execute(
        plannedNode({
          type: 'condition',
          params: { left: 'a', op: 'equals', right: 'a' },
          on_true: null,
          on_false: null,
        }),
        ctx,
      ),
    ).resolves.toMatchObject({ kind: 'succeeded', output: { result: true } });
  });
});

describe('sensitiveNodeTypes', () => {
  it('REQ-017: lists exactly the catalog types that require approval, for latestSensitiveStepBefore', () => {
    expect(sensitiveNodeTypes(catalog)).toEqual(['order_action']);
  });
});
