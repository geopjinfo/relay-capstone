import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { Approval } from '@relay/db';
import {
  createApprovalService,
  type ApprovalRepositories,
} from '../../../src/services/approval-service.js';

const log = pino({ level: 'silent' });
const approval: Approval = {
  id: 'apr_1',
  runId: 'run_1',
  nodeId: 'gate',
  stepSeq: 1,
  message: 'ok?',
  status: 'approved',
  decidedBy: 'demo-approver',
  decidedAt: new Date(0),
  createdAt: new Date(0),
};

/** Fakes where the job is not parked although the approval was pending: a broken invariant. */
function brokenRepos(calls: string[]): ApprovalRepositories {
  return {
    approvals: {
      list: () => Promise.resolve([]),
      listPage: () => Promise.resolve({ approvals: [], next: null }),
      getListed: () => Promise.resolve(null),
      findRunId: () => Promise.resolve('run_1'),
      decidePending: () => Promise.resolve({ kind: 'decided', approval }),
    },
    jobs: {
      lockForUpdate: () => {
        calls.push('lock');
        return Promise.resolve(null);
      },
      markReady: () => Promise.resolve(false),
      endUnleased: () => Promise.resolve(false),
    },
    steps: { cancelUnleasedWaits: () => Promise.resolve(0) },
    runs: { load: () => Promise.resolve(null), cancelUnleased: () => Promise.resolve(false) },
  };
}

describe('approval service', () => {
  it.each(['approved', 'rejected'] as const)(
    'REQ-056: %s on a pending approval whose job is not parked throws, so the decision rolls back',
    async (decision) => {
      const calls: string[] = [];
      const repos = brokenRepos(calls);
      const svc = createApprovalService({
        uow: { transaction: (fn) => fn(repos) },
        pageKey: () => null,
      });
      await expect(svc.decide('apr_1', decision, log)).rejects.toThrow(/not parked/);
      // The job lock came first (D-067).
      expect(calls[0]).toBe('lock');
    },
  );
});
