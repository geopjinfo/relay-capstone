import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { Approval, Decider, NewAuditEvent, RunState } from '@relay/db';
import { TEST_SOURCE } from '../../support/audit-fakes.js';
import type { Actor } from '../../../src/lib/permissions.js';
import {
  createApprovalService,
  deciderFor,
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
  decidedVia: 'demo_token',
  decidedByUserId: null,
  decidedRole: null,
  comment: null,
};

const run = (triggeredByUserId: string | null = null): RunState => ({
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
  triggeredByUserId,
});

const session = (
  userId: string,
  role: 'viewer' | 'approver' | 'editor' = 'approver',
  grants: Record<string, 'editor' | 'approver'> = {},
): Actor => ({
  kind: 'session',
  sessionId: 'ses_1',
  userId,
  workspaceId: 'ws_default',
  role,
  grants: new Map(Object.entries(grants)),
  caps: new Map(),
});

/** Fakes for one decision; `jobState` decides whether the invariant holds. */
function repos(opts: {
  calls: string[];
  parked: boolean;
  startedBy?: string | null;
  deciders?: Decider[];
  audited?: NewAuditEvent[];
}): ApprovalRepositories {
  return {
    approvals: {
      list: () => Promise.resolve([]),
      listPage: () => Promise.resolve({ approvals: [], next: null }),
      getListed: () => Promise.resolve(null),
      findRunId: () => Promise.resolve('run_1'),
      decidePending: (_id, _decision, decider) => {
        opts.calls.push('decide');
        if (typeof decider !== 'string') opts.deciders?.push(decider);
        return Promise.resolve({ kind: 'decided', approval });
      },
    },
    jobs: {
      lockForUpdate: () => {
        opts.calls.push('lock');
        return Promise.resolve(
          opts.parked ? { state: 'parked', leaseVersion: 1, runAt: new Date(0) } : null,
        );
      },
      markReady: () => Promise.resolve(opts.parked),
      endUnleased: () => Promise.resolve(opts.parked),
    },
    steps: { cancelUnleasedWaits: () => Promise.resolve(0) },
    runs: {
      load: () => {
        opts.calls.push('load');
        return Promise.resolve(run(opts.startedBy ?? null));
      },
      cancelUnleased: () => Promise.resolve(opts.parked),
    },
    audit: {
      append: (event) => {
        opts.calls.push('audit');
        opts.audited?.push(event);
        return Promise.resolve();
      },
    },
  };
}

const uowOf = (r: ApprovalRepositories) => ({
  transaction: <T>(fn: (x: ApprovalRepositories) => Promise<T>) => fn(r),
});

describe('approval service', () => {
  it.each(['approved', 'rejected'] as const)(
    'REQ-056: %s on a pending approval whose job is not parked throws, so the decision rolls back',
    async (decision) => {
      const calls: string[] = [];
      const svc = createApprovalService({
        pageKey: () => null,
        uow: uowOf(repos({ calls, parked: false })),
      });
      await expect(svc.decide('apr_1', decision, {}, log, TEST_SOURCE)).rejects.toThrow(
        /not parked/,
      );
      // The job lock came first, then the run read, then the approval (D-067).
      expect(calls.slice(0, 3)).toEqual(['lock', 'load', 'decide']);
    },
  );

  it('REQ-214: the decider is the demo approver, a key id, or a person with their role there', () => {
    expect(deciderFor({}, 'wf_a')).toEqual({ by: 'demo-approver', via: 'demo_token' });
    expect(deciderFor({ actor: { kind: 'demo_token' }, comment: 'fine' }, 'wf_a')).toEqual({
      by: 'demo-approver',
      via: 'demo_token',
      comment: 'fine',
    });
    const key: Actor = { kind: 'api_key', keyId: 'key_1', workspaceId: 'ws_default', scopes: [] };
    expect(deciderFor({ actor: key }, 'wf_a')).toEqual({ by: 'key_1', via: 'api_key' });
    expect(deciderFor({ actor: session('usr_1', 'viewer', { wf_a: 'approver' }) }, 'wf_a')).toEqual(
      { by: 'usr_1', via: 'session', userId: 'usr_1', role: 'approver' },
    );
    // A grant on another workflow doesn't count, and a grant never lowers the role.
    expect(deciderFor({ actor: session('usr_1', 'viewer', { wf_b: 'editor' }) }, 'wf_a').role).toBe(
      'viewer',
    );
    expect(
      deciderFor({ actor: session('usr_1', 'editor', { wf_a: 'approver' }) }, 'wf_a').role,
    ).toBe('editor');
  });

  it('REQ-461: a Slack click is recorded as the linked person, with their role, via slack', () => {
    const actor = session('usr_1', 'viewer', { wf_a: 'approver' });
    expect(deciderFor({ actor, via: 'slack', comment: 'Wrong amount' }, 'wf_a')).toEqual({
      by: 'usr_1',
      via: 'slack',
      userId: 'usr_1',
      role: 'approver',
      comment: 'Wrong amount',
    });
  });

  it('REQ-462: a Teams press is recorded as the linked person, with their role, via teams', () => {
    const actor = session('usr_1', 'viewer', { wf_a: 'approver' });
    expect(deciderFor({ actor, via: 'teams' }, 'wf_a')).toEqual({
      by: 'usr_1',
      via: 'teams',
      userId: 'usr_1',
      role: 'approver',
    });
  });

  it('REQ-451: the recorded decider role is the role a project grant leaves on the workflow', () => {
    const capped: Actor = {
      kind: 'session',
      sessionId: 'ses_1',
      userId: 'usr_1',
      workspaceId: 'ws_default',
      role: 'editor',
      grants: new Map(),
      caps: new Map([['wf_a', 'approver']]),
    };
    expect(deciderFor({ actor: capped }, 'wf_a').role).toBe('approver');
    expect(deciderFor({ actor: capped }, 'wf_b').role).toBe('editor');
  });

  it('REQ-214: with no-self-approval on, the person who started the run is refused', async () => {
    const calls: string[] = [];
    const svc = createApprovalService({
      pageKey: () => null,
      uow: uowOf(repos({ calls, parked: true, startedBy: 'usr_1' })),
      noSelfApproval: true,
    });
    const self = await svc.decide(
      'apr_1',
      'approved',
      { actor: session('usr_1') },
      log,
      TEST_SOURCE,
    );
    expect(self).toEqual({
      ok: false,
      error: {
        code: 'forbidden',
        message: 'You started this run, so someone else must decide its approval',
      },
    });
    const other = await svc.decide(
      'apr_1',
      'approved',
      { actor: session('usr_2') },
      log,
      TEST_SOURCE,
    );
    expect(other.ok).toBe(true);
  });

  it('REQ-214: with the rule off, or for a token, the starter may decide', async () => {
    const off = createApprovalService({
      pageKey: () => null,
      uow: uowOf(repos({ calls: [], parked: true, startedBy: 'usr_1' })),
    });
    expect(
      (await off.decide('apr_1', 'approved', { actor: session('usr_1') }, log, TEST_SOURCE)).ok,
    ).toBe(true);
    const token = createApprovalService({
      pageKey: () => null,
      uow: uowOf(repos({ calls: [], parked: true, startedBy: 'usr_1' })),
      noSelfApproval: true,
    });
    expect(
      (await token.decide('apr_1', 'approved', { actor: { kind: 'demo_token' } }, log, TEST_SOURCE))
        .ok,
    ).toBe(true);
  });

  it('REQ-214: the comment and the identity reach the repository', async () => {
    const deciders: Decider[] = [];
    const svc = createApprovalService({
      pageKey: () => null,
      uow: uowOf(repos({ calls: [], parked: true, deciders })),
    });
    await svc.decide(
      'apr_1',
      'rejected',
      { actor: session('usr_9'), comment: 'too much' },
      log,
      TEST_SOURCE,
    );
    expect(deciders).toEqual([
      { by: 'usr_9', via: 'session', userId: 'usr_9', role: 'approver', comment: 'too much' },
    ]);
  });

  it.each(['approved', 'rejected'] as const)(
    'REQ-215: %s is audited last in its transaction, after every lock, with the comment',
    async (decision) => {
      const calls: string[] = [];
      const audited: NewAuditEvent[] = [];
      const svc = createApprovalService({
        pageKey: () => null,
        uow: uowOf(repos({ calls, parked: true, audited })),
      });
      const source = {
        ...TEST_SOURCE,
        actorType: 'user',
        actorId: 'usr_9',
        channel: 'console',
      } as const;
      const res = await svc.decide(
        'apr_1',
        decision,
        { actor: session('usr_9'), comment: 'checked' },
        log,
        source,
      );
      expect(res.ok).toBe(true);
      expect(calls.at(-1)).toBe('audit');
      expect(calls.indexOf('audit')).toBeGreaterThan(calls.lastIndexOf('load'));
      const [row] = audited;
      expect(audited).toHaveLength(1);
      expect({ ...row, summary: undefined }).toEqual({
        ...source,
        area: 'approvals',
        action: decision,
        targetType: 'approval',
        targetId: 'apr_1',
        outcome: 'success',
        summary: undefined,
      });
      expect(row?.summary).toMatchObject({
        run_id: 'run_1',
        node_id: approval.nodeId,
        comment: 'checked',
      });
    },
  );

  it('REQ-215: a refused decision writes no audit row', async () => {
    const calls: string[] = [];
    const svc = createApprovalService({
      pageKey: () => null,
      uow: uowOf(repos({ calls, parked: true, startedBy: 'usr_1' })),
      noSelfApproval: true,
    });
    const res = await svc.decide(
      'apr_1',
      'approved',
      { actor: session('usr_1') },
      log,
      TEST_SOURCE,
    );
    expect(res.ok).toBe(false);
    expect(calls).not.toContain('audit');
  });
});
