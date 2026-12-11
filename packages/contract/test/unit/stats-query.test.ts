import { describe, expect, it } from 'vitest';
import { AiSpendQuery, FailureStatsQuery, WorkflowStatsQuery } from '../../src/index.js';

describe('stats query schemas (REQ-250)', () => {
  it('REQ-250: only the per-workflow stats take hourly, and only as "true"', () => {
    expect(WorkflowStatsQuery.safeParse({ hourly: 'true' }).success).toBe(true);
    expect(WorkflowStatsQuery.safeParse({ hourly: '1' }).success).toBe(false);
    // The failures and AI spend reads are strict window queries, so the flag is a 400 there.
    expect(FailureStatsQuery.safeParse({ hourly: 'true' }).success).toBe(false);
    expect(AiSpendQuery.safeParse({ hourly: 'true' }).success).toBe(false);
    expect(FailureStatsQuery.safeParse({ workflowId: 'wf_a' }).success).toBe(true);
  });
});
