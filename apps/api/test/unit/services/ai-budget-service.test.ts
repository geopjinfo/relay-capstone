import { describe, expect, it } from 'vitest';
import { AiBudgetKeyQuery, AiBudgetUpdate } from '@relay/contract';
import type { AiBudget, AiBudgetKey, AiBudgetRepository, UnitOfWork } from '@relay/db';
import {
  createAiBudgetService,
  nestingIssues,
  type AiBudgetRepos,
} from '../../../src/services/ai-budget-service.js';
import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';

/** Budgets in memory, recording the order of calls so the lock can be seen to come first. */
function fakeRepos() {
  const calls: string[] = [];
  const rows = new Map<string, AiBudget>();
  const id = (k: AiBudgetKey) => `${k.scope}:${k.workflowId}`;
  const aiBudgets: AiBudgetRepository = {
    lock: () => {
      calls.push('lock');
      return Promise.resolve();
    },
    list: () => {
      calls.push('list');
      return Promise.resolve([...rows.values()]);
    },
    put: (key, limitMicros, by) => {
      calls.push('put');
      const before = rows.get(id(key))?.limitMicros ?? null;
      rows.set(id(key), {
        ...key,
        limitMicros,
        updatedAt: new Date(0),
        updatedBy: by,
        spentMicros: null,
      });
      return Promise.resolve(before);
    },
    remove: (key) => {
      calls.push('remove');
      const before = rows.get(id(key))?.limitMicros ?? null;
      rows.delete(id(key));
      return Promise.resolve(before);
    },
    workflowExists: () => {
      calls.push('workflowExists');
      return Promise.resolve(true);
    },
    monthStart: () => Promise.resolve(new Date(0)),
  };
  const repos: AiBudgetRepos = { aiBudgets, audit: fakeAudit() };
  const uow: UnitOfWork<AiBudgetRepos> = { transaction: (fn) => fn(repos) };
  return { calls, uow };
}

const ws = (limit: string) => ({ scope: 'workspace' as const, workflowId: '', limitMicros: limit });
const wf = (id: string, limit: string) => ({
  scope: 'workflow' as const,
  workflowId: id,
  limitMicros: limit,
});
const run = (id: string, limit: string) => ({
  scope: 'run' as const,
  workflowId: id,
  limitMicros: limit,
});

describe('AI budget nesting (REQ-417)', () => {
  it('REQ-417: nested budgets, equal limits included, raise nothing', () => {
    expect(
      nestingIssues([ws('100'), wf('a', '100'), wf('b', '40'), run('', '40'), run('a', '100')]),
    ).toEqual([]);
  });

  it('REQ-417: a workflow budget above the workspace budget is named', () => {
    expect(nestingIssues([ws('100'), wf('a', '101')])).toEqual([
      expect.objectContaining({ code: 'budget_not_nested', path: 'workflow:a' }),
    ]);
  });

  it('REQ-417: a run cap for every workflow sits inside every workflow budget and the workspace', () => {
    const issues = nestingIssues([ws('100'), wf('a', '50'), wf('b', '20'), run('', '30')]);
    expect(issues.map((i) => i.path)).toEqual(['run:*']);
    expect(issues[0]?.message).toContain('workflow b');
  });

  it("REQ-417: a run cap for one workflow sits inside that workflow's budget, not another's", () => {
    expect(nestingIssues([wf('a', '50'), wf('b', '20'), run('a', '30')])).toEqual([]);
    expect(nestingIssues([wf('a', '20'), run('a', '30')])).toEqual([
      expect.objectContaining({ path: 'run:a' }),
    ]);
  });

  it('REQ-417: compares past 2^53 without rounding', () => {
    expect(nestingIssues([ws('9007199254740992'), wf('a', '9007199254740993')])).toHaveLength(1);
  });

  it('REQ-417: the request shapes refuse a missing or stray workflow id and non-digit limits', () => {
    expect(AiBudgetUpdate.safeParse({ scope: 'workflow', limit_micros: '1' }).success).toBe(false);
    expect(
      AiBudgetUpdate.safeParse({ scope: 'workspace', workflow_id: 'a', limit_micros: '1' }).success,
    ).toBe(false);
    expect(AiBudgetUpdate.safeParse({ scope: 'run', limit_micros: '1' }).success).toBe(true);
    for (const bad of ['1.5', '-1', '01', '1e3', '1000000000000001']) {
      expect(AiBudgetUpdate.safeParse({ scope: 'workspace', limit_micros: bad }).success, bad).toBe(
        false,
      );
    }
    expect(AiBudgetKeyQuery.safeParse({ scope: 'workflow' }).success).toBe(false);
    expect(AiBudgetKeyQuery.safeParse({ scope: 'run', workflowId: 'a' }).success).toBe(true);
  });

  it('REQ-417: a change takes the workspace lock before it reads the budgets it checks', async () => {
    const { calls, uow } = fakeRepos();
    const service = createAiBudgetService({ uow });
    expect((await service.put({ scope: 'workflow', workflowId: 'a' }, '10', TEST_SOURCE)).ok).toBe(
      true,
    );
    expect(calls).toEqual(['lock', 'workflowExists', 'list', 'put']);
    calls.length = 0;
    expect((await service.remove({ scope: 'workflow', workflowId: 'a' }, TEST_SOURCE)).ok).toBe(
      true,
    );
    expect(calls).toEqual(['lock', 'remove']);
  });
});
