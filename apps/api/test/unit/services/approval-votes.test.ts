import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type {
  StoredApprovalPolicy as ApprovalPolicy,
  ListedApproval,
  RunState,
  VoteOutcome,
} from '@relay/db';
import type { Actor } from '../../../src/lib/permissions.js';
import { TEST_SOURCE } from '../../support/audit-fakes.js';
import {
  createApprovalService,
  type ApprovalRepositories,
} from '../../../src/services/approval-service.js';

const log = pino({ level: 'silent' });

const gate = (status: ListedApproval['status']): ListedApproval => ({
  id: 'apr_1',
  runId: 'run_1',
  workflowId: 'wf_a',
  nodeId: 'gate',
  stepSeq: 1,
  message: 'Refund 500?',
  status,
  decidedBy: null,
  decidedAt: null,
  createdAt: new Date(0),
  decidedVia: null,
  decidedByUserId: null,
  decidedRole: null,
  comment: null,
});

const run: RunState = {
  id: 'run_1',
  workflowId: 'wf_a',
  status: 'waiting_approval',
  snapshot: {
    id: 'wf_a',
    name: 'A',
    trigger: { type: 'manual' },
    entry: 'n',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [{ id: 'n', type: 'notify', params: {}, next: null }],
  },
  triggerType: 'manual',
  input: {},
  currentNodeId: 'gate',
  stepsExecuted: 1,
  aiTokensUsed: 0,
  error: null,
  cancelRequestedAt: null,
  reclaimCount: 0,
  traceId: null,
  traceParent: null,
  createdAt: new Date(0),
  startedAt: null,
  finishedAt: null,
  workspaceId: 'ws_default',
  secretPins: {},
  triggeredByUserId: null,
};

const policy: ApprovalPolicy = {
  workflowId: 'wf_a',
  nodeId: 'gate',
  version: 1,
  requiredApprovals: 2,
  approverUserIds: [],
  createdBy: 'usr_admin',
  createdAt: new Date(0),
  formSchema: null,
  expiresAfterSeconds: null,
  escalateAfterSeconds: null,
  escalationUserIds: [],
  remindEverySeconds: null,
  assigneeInputPath: null,
};

const person: Actor = {
  kind: 'session',
  sessionId: 'ses_1',
  userId: 'usr_1',
  workspaceId: 'ws_default',
  role: 'viewer',
  grants: new Map([['wf_a', 'approver']]),
  caps: new Map(),
};

interface World {
  readonly calls: string[];
  readonly roles: string[];
}

/** The service over a 2-of-M gate read as `status`, whose vote insert answers `outcome`. */
function serviceFor(w: World, status: ListedApproval['status'], outcome: VoteOutcome) {
  const r: ApprovalRepositories = {
    approvals: {
      list: () => Promise.resolve([]),
      listPage: () => Promise.resolve({ approvals: [], next: null }),
      getListed: () => Promise.resolve(gate(status)),
      findRunId: () => Promise.resolve('run_1'),
      decidePending: () => {
        w.calls.push('decide');
        return Promise.resolve({ kind: 'not_pending', exists: true });
      },
    },
    jobs: {
      lockForUpdate: () =>
        Promise.resolve({ state: 'parked', leaseVersion: 1, runAt: new Date(0) }),
      markReady: () => Promise.resolve(true),
      endUnleased: () => Promise.resolve(true),
    },
    steps: { cancelUnleasedWaits: () => Promise.resolve(0) },
    runs: { load: () => Promise.resolve(run), cancelUnleased: () => Promise.resolve(true) },
    audit: {
      append: () => {
        w.calls.push('audit');
        return Promise.resolve();
      },
    },
    policies: {
      pinnedFor: () => Promise.resolve(policy),
      castVote: (_id, vote) => {
        w.calls.push('vote');
        w.roles.push(vote.role);
        return Promise.resolve(outcome);
      },
      listVotes: () => {
        w.calls.push('count');
        return Promise.resolve([]);
      },
      saveAnswer: () => Promise.resolve(),
      isExpired: () => Promise.resolve(false),
      isEscalated: () => Promise.resolve(false),
      assigneeOf: () => Promise.resolve(null),
    },
  };
  return createApprovalService({
    pageKey: () => null,
    uow: { transaction: (fn) => fn(r) },
  });
}

describe('approval votes', () => {
  it('REQ-287: a vote whose approval was deleted after the job lock is the same 409 as a closed gate', async () => {
    // A gate that reads as decided returns before any vote, so its outcome here is never used.
    const closed = await serviceFor({ calls: [], roles: [] }, 'approved', 'counted').decide(
      'apr_1',
      'approved',
      { actor: person },
      log,
      TEST_SOURCE,
    );
    const w: World = { calls: [], roles: [] };
    const gone = await serviceFor(w, 'pending', 'gone').decide(
      'apr_1',
      'approved',
      { actor: person },
      log,
      TEST_SOURCE,
    );
    expect(gone.ok).toBe(false);
    expect(closed.ok).toBe(false);
    if (gone.ok || closed.ok) return;
    expect(gone.error.code).toBe('approval_already_decided');
    expect(gone.error).toEqual(closed.error);
    // Nothing runs after the failed insert, whose transaction is already aborted.
    expect(w.calls).toEqual(['vote']);
    // The vote carries the role the person holds on this workflow, from its grant, not a default.
    expect(w.roles).toEqual(['approver']);
  });

  it('REQ-287: a repeat vote by the same person stays a 409 that says so', async () => {
    const res = await serviceFor({ calls: [], roles: [] }, 'pending', 'repeat').decide(
      'apr_1',
      'approved',
      { actor: person },
      log,
      TEST_SOURCE,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('approval_already_decided');
      expect(res.error.message).toBe('You have already approved apr_1');
    }
  });
});
