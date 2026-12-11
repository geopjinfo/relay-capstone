import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type {
  StoredApprovalPolicy as ApprovalPolicy,
  ApprovalReceipt,
  ListedApproval,
  NewAuditEvent,
  RunState,
} from '@relay/db';
import type { Actor } from '../../../src/lib/permissions.js';
import { TEST_SOURCE } from '../../support/audit-fakes.js';
import { approvalContextSha256, checkChain } from '../../../src/lib/approval-receipt.js';
import {
  createApprovalService,
  type ApprovalRepositories,
  type DecisionInput,
} from '../../../src/services/approval-service.js';

const log = pino({ level: 'silent' });
const DECIDED_AT = new Date('2026-12-08T12:00:00.123Z');

const gate = (status: ListedApproval['status'] = 'pending'): ListedApproval => ({
  id: 'apr_1',
  runId: 'run_1',
  workflowId: 'wf_a',
  nodeId: 'gate',
  stepSeq: 4,
  message: 'Refund 500 to ord_1?',
  status,
  decidedBy: null,
  decidedAt: null,
  createdAt: new Date(0),
  decidedVia: null,
  decidedByUserId: null,
  decidedRole: null,
  comment: null,
});
const CONTEXT = approvalContextSha256(gate());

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

interface World {
  calls: string[];
  receipts: ApprovalReceipt[];
  audited: NewAuditEvent[];
  status: ListedApproval['status'];
}

function repos(w: World, withStore = true): ApprovalRepositories {
  return {
    approvals: {
      list: () => Promise.resolve([]),
      listPage: () => Promise.resolve({ approvals: [], next: null }),
      getListed: () => {
        w.calls.push('read gate');
        return Promise.resolve(gate(w.status));
      },
      findRunId: () => Promise.resolve('run_1'),
      decidePending: (_id, decision, decider) => {
        w.calls.push('decide');
        if (w.status !== 'pending') return Promise.resolve({ kind: 'not_pending', exists: true });
        const by = typeof decider === 'string' ? decider : decider.by;
        return Promise.resolve({
          kind: 'decided',
          approval: { ...gate(decision), decidedBy: by, decidedAt: DECIDED_AT },
        });
      },
    },
    jobs: {
      lockForUpdate: () => {
        w.calls.push('lock');
        return Promise.resolve({ state: 'parked', leaseVersion: 1, runAt: new Date(0) });
      },
      markReady: () => Promise.resolve(true),
      endUnleased: () => Promise.resolve(true),
    },
    steps: { cancelUnleasedWaits: () => Promise.resolve(0) },
    runs: {
      load: () => {
        w.calls.push('load');
        return Promise.resolve(run);
      },
      cancelUnleased: () => Promise.resolve(true),
    },
    audit: {
      append: (event) => {
        w.calls.push('audit');
        w.audited.push(event);
        return Promise.resolve();
      },
    },
    ...(withStore
      ? {
          approvalReceipts: {
            tail: () => {
              const last = w.receipts.at(-1);
              return Promise.resolve(
                last === undefined
                  ? null
                  : { chainIndex: last.chainIndex, receiptSha256: last.receiptSha256 },
              );
            },
            append: (r) => {
              w.calls.push('receipt');
              w.receipts.push(r);
              return Promise.resolve();
            },
          },
        }
      : {}),
  };
}

const world = (): World => ({ calls: [], receipts: [], audited: [], status: 'pending' });
const uowOf = (r: ApprovalRepositories) => ({
  transaction: <T>(fn: (x: ApprovalRepositories) => Promise<T>) => fn(r),
});
const service = (w: World, receipts = true) =>
  createApprovalService({ pageKey: () => null, uow: uowOf(repos(w)), receipts });

describe('approval receipts in the decision (REQ-383)', () => {
  it('REQ-383: a header that is not the gate context hash refuses the decision and writes nothing', async () => {
    const w = world();
    const res = await service(w).decide(
      'apr_1',
      'approved',
      { contextSha256: 'f'.repeat(64) },
      log,
      TEST_SOURCE,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('approval_context_mismatch');
    expect(w.calls).toEqual(['lock', 'load', 'read gate']);
    expect(w.receipts).toEqual([]);
  });

  it('REQ-383: a matching header decides, appends a verified receipt and anchors it in the audit row', async () => {
    const w = world();
    const res = await service(w).decide(
      'apr_1',
      'approved',
      { contextSha256: CONTEXT },
      log,
      TEST_SOURCE,
    );
    expect(res.ok).toBe(true);
    // Receipt after the run read and before the audit: jobs, approvals, runs, then the rest.
    expect(w.calls).toEqual(['lock', 'load', 'read gate', 'decide', 'load', 'receipt', 'audit']);
    const [receipt] = w.receipts;
    expect(receipt).toMatchObject({
      runId: 'run_1',
      chainIndex: 1,
      prevReceiptSha256: null,
      approvalId: 'apr_1',
      stepSeq: 4,
      contextSha256: CONTEXT,
      decision: 'approved',
      decidedBy: 'demo-approver',
      decidedVia: 'demo_token',
      decidedAt: DECIDED_AT,
      contextVerified: true,
    });
    expect(checkChain(w.receipts)).toEqual({ consistent: true, brokenAt: null });
    expect(w.audited[0]?.summary).toMatchObject({
      context_sha256: CONTEXT,
      context_verified: true,
      receipt_sha256: receipt?.receiptSha256,
      chain_index: 1,
    });
  });

  it('REQ-383: without the header the decision goes ahead, unverified, and the next one links to it', async () => {
    const w = world();
    expect((await service(w).decide('apr_1', 'approved', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect((await service(w).decide('apr_1', 'rejected', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(w.receipts.map((r) => [r.chainIndex, r.contextVerified])).toEqual([
      [1, false],
      [2, false],
    ]);
    expect(w.receipts[1]?.prevReceiptSha256).toBe(w.receipts[0]?.receiptSha256);
    expect(checkChain(w.receipts).consistent).toBe(true);
  });

  it('REQ-383: a decided gate with a wrong header still answers approval_already_decided', async () => {
    const w = { ...world(), status: 'approved' as const };
    const res = await service(w).decide(
      'apr_1',
      'approved',
      { contextSha256: 'f'.repeat(64) },
      log,
      TEST_SOURCE,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('approval_already_decided');
    expect(w.receipts).toEqual([]);
  });

  it('REQ-383: with receipts off the header is ignored and nothing extra is read or written', async () => {
    const w = world();
    const res = await service(w, false).decide(
      'apr_1',
      'approved',
      { contextSha256: 'f'.repeat(64) },
      log,
      TEST_SOURCE,
    );
    expect(res.ok).toBe(true);
    expect(w.calls).toEqual(['lock', 'load', 'decide', 'load', 'audit']);
    expect(w.receipts).toEqual([]);
    expect(w.audited[0]?.summary).not.toHaveProperty('context_sha256');
  });

  it('REQ-383: receipts on without a store is a wiring fault, not a silent skip', async () => {
    const w = world();
    const svc = createApprovalService({
      pageKey: () => null,
      uow: uowOf(repos(w, false)),
      receipts: true,
    });
    await expect(svc.decide('apr_1', 'approved', {}, log, TEST_SOURCE)).rejects.toThrow(/no store/);
  });

  describe('with approval policies', () => {
    const policy: ApprovalPolicy = {
      workflowId: 'wf_a',
      nodeId: 'gate',
      version: 1,
      requiredApprovals: 2,
      approverUserIds: ['usr_1', 'usr_2'],
      createdBy: 'usr_admin',
      createdAt: new Date(0),
      formSchema: null,
      expiresAfterSeconds: 60,
      escalateAfterSeconds: null,
      escalationUserIds: [],
      remindEverySeconds: null,
      assigneeInputPath: null,
    };
    const person = (userId: string): Actor => ({
      kind: 'session',
      sessionId: `ses_${userId}`,
      userId,
      workspaceId: 'ws_default',
      role: 'approver',
      grants: new Map(),
      caps: new Map(),
    });

    function withPolicies(w: World, votes: string[]): ApprovalRepositories {
      return {
        ...repos(w),
        policies: {
          pinnedFor: () => Promise.resolve(policy),
          castVote: (_id, vote) => {
            w.calls.push('vote');
            if (votes.includes(vote.userId)) return Promise.resolve('repeat' as const);
            votes.push(vote.userId);
            return Promise.resolve('counted' as const);
          },
          listVotes: () =>
            Promise.resolve(
              votes.map((userId) => ({
                userId,
                role: 'approver' as const,
                comment: null,
                votedAt: new Date(0),
              })),
            ),
          saveAnswer: () => {
            w.calls.push('answer');
            return Promise.resolve();
          },
          isExpired: () => Promise.resolve(true),
          isEscalated: () => Promise.resolve(false),
          assigneeOf: () => Promise.resolve(null),
        },
      };
    }
    const svc = (w: World, votes: string[]) =>
      createApprovalService({
        pageKey: () => null,
        uow: uowOf(withPolicies(w, votes)),
        receipts: true,
      });
    const as = (userId: string, contextSha256?: string): DecisionInput => ({
      actor: person(userId),
      ...(contextSha256 === undefined ? {} : { contextSha256 }),
    });

    it('REQ-383: a wrong header on a 2-of-2 gate is refused before any vote is cast', async () => {
      const w = world();
      const votes: string[] = [];
      const res = await svc(w, votes).decide(
        'apr_1',
        'approved',
        as('usr_1', 'f'.repeat(64)),
        log,
        TEST_SOURCE,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe('approval_context_mismatch');
      expect(w.calls).not.toContain('vote');
      expect(w.calls).not.toContain('answer');
      expect(votes).toEqual([]);
    });

    it('REQ-383: the first vote is audited with its context and no receipt; the deciding vote appends link 1', async () => {
      const w = world();
      const votes: string[] = [];
      expect(
        (await svc(w, votes).decide('apr_1', 'approved', as('usr_1', CONTEXT), log, TEST_SOURCE))
          .ok,
      ).toBe(true);
      expect(w.receipts).toEqual([]);
      expect(w.audited[0]?.action).toBe('vote_recorded');
      expect(w.audited[0]?.summary).toMatchObject({
        context_sha256: CONTEXT,
        context_verified: true,
      });
      expect(
        (await svc(w, votes).decide('apr_1', 'approved', as('usr_2'), log, TEST_SOURCE)).ok,
      ).toBe(true);
      expect(w.receipts.map((r) => [r.chainIndex, r.decidedBy, r.contextVerified])).toEqual([
        [1, 'usr_2', false],
      ]);
    });

    it('REQ-383: an expiry is receipted as the system, unverified, and the link checks', async () => {
      const w = world();
      const res = await svc(w, []).expire('apr_1', log, TEST_SOURCE);
      expect(res.ok).toBe(true);
      expect(w.receipts).toHaveLength(1);
      expect(w.receipts[0]).toMatchObject({
        decision: 'rejected',
        decidedBy: 'approval-expiry',
        decidedVia: null,
        contextVerified: false,
      });
      expect(checkChain(w.receipts)).toEqual({ consistent: true, brokenAt: null });
    });
  });
});
