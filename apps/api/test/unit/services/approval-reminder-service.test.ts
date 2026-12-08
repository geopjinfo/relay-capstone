import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { WebhookPayload } from '@relay/contract';
import type {
  ApprovalPolicyRepository,
  DerivedDelivery,
  DueNotice,
  NoticeRun,
  UnitOfWork,
  WebhookDeriveRepository,
  WebhookEndpointRecord,
} from '@relay/db';
import {
  createApprovalReminderSweeper,
  noticeEventIdOf,
  noticePayload,
} from '../../../src/services/approval-reminder-service.js';

const AT = new Date(Date.UTC(2026, 11, 8, 1, 0, 0));

const run = (over: Partial<NoticeRun> = {}): NoticeRun => ({
  workspaceId: 'ws_default',
  runId: 'run_1',
  workflowId: 'wf_pay',
  eventSeq: 4,
  currentNodeId: 'gate',
  runStatus: 'waiting_approval',
  approvalStatus: 'pending',
  ...over,
});

const endpoint = (
  id: string,
  over: Partial<WebhookEndpointRecord> = {},
): WebhookEndpointRecord => ({
  id,
  workspaceId: 'ws_default',
  kind: 'slack',
  url: 'https://hooks.slack.com/services/x',
  description: '',
  eventTypes: ['run.waiting_approval'],
  workflowId: null,
  secretVersion: 1,
  secretCiphertext: Buffer.alloc(0),
  disabledAt: null,
  disabledReason: null,
  failingSince: null,
  createdAt: AT,
  updatedAt: AT,
  ...over,
});

type Policies = Pick<ApprovalPolicyRepository, 'dueNotices' | 'recordNotice' | 'noticeRun'>;

function setup(due: DueNotice[], runs: Record<string, NoticeRun | null | 'throw'>) {
  const inserted: DerivedDelivery[] = [];
  const recorded = new Set<string>();
  let nextId = 10;
  const policies: Policies = {
    dueNotices: (limit) => Promise.resolve(due.slice(0, limit)),
    recordNotice: (approvalId, kind, number) => {
      const key = `${approvalId}:${kind}:${String(number)}`;
      if (recorded.has(key)) return Promise.resolve(undefined);
      recorded.add(key);
      nextId += 1;
      return Promise.resolve(String(nextId));
    },
    noticeRun: (approvalId) => {
      const r = runs[approvalId];
      if (r === 'throw') return Promise.reject(new Error('database went away'));
      return Promise.resolve(r ?? null);
    },
  };
  const webhookDerive: WebhookDeriveRepository = {
    activeEndpoints: () =>
      Promise.resolve([
        endpoint('whk_all'),
        endpoint('whk_failures', { eventTypes: ['run.failed'] }),
        endpoint('whk_other', { workflowId: 'wf_other' }),
        endpoint('whk_pay', { workflowId: 'wf_pay', kind: 'email' }),
      ]),
    insert: (_ws, rows) => {
      inserted.push(...rows);
      return Promise.resolve(rows.length);
    },
  };
  const uow: UnitOfWork<{
    readonly policies: Policies;
    readonly webhookDerive: WebhookDeriveRepository;
  }> = {
    // A rejected callback rolls back: drop what it recorded, as the database would.
    transaction: async (fn) => {
      const before = new Set(recorded);
      const mark = inserted.length;
      try {
        return await fn({ policies, webhookDerive });
      } catch (err) {
        recorded.clear();
        for (const k of before) recorded.add(k);
        inserted.length = mark;
        throw err;
      }
    },
  };
  const sweeper = createApprovalReminderSweeper({
    uow,
    everyMs: 60_000,
    batch: 10,
    log: pino({ level: 'silent' }),
    now: () => AT,
  });
  return { sweeper, inserted, recorded };
}

describe('approval reminder sweeper', () => {
  it('REQ-488: queues one delivery per subscribed endpoint matching the workflow, and only once', async () => {
    const { sweeper, inserted } = setup([{ approvalId: 'apr_1', kind: 'reminder', number: 2 }], {
      apr_1: run(),
    });
    expect(await sweeper.sweep()).toBe(1);
    expect(await sweeper.sweep()).toBe(0);
    expect(inserted.map((d) => d.endpointId)).toEqual(['whk_all', 'whk_pay']);
    const [first] = inserted;
    expect(first?.eventId).toBe('1-11');
    expect(first?.eventType).toBe('run.waiting_approval');
    expect(new Set(inserted.map((d) => d.id)).size).toBe(2);
    expect(WebhookPayload.parse(first?.payload).data.notice).toEqual({
      kind: 'reminder',
      number: 2,
    });
  });

  it('REQ-488: a decided gate or a finished run records the notice and sends nothing', async () => {
    const { sweeper, inserted, recorded } = setup(
      [
        { approvalId: 'apr_d', kind: 'reminder', number: 1 },
        { approvalId: 'apr_r', kind: 'escalated', number: 1 },
        { approvalId: 'apr_gone', kind: 'reminder', number: 1 },
      ],
      {
        apr_d: run({ approvalStatus: 'approved' }),
        apr_r: run({ runStatus: 'cancelled' }),
        apr_gone: null,
      },
    );
    expect(await sweeper.sweep()).toBe(3);
    expect(inserted).toEqual([]);
    expect(recorded.size).toBe(3);
  });

  it('REQ-488: one failing notice rolls back alone, stays owed, and the others still go', async () => {
    const { sweeper, inserted, recorded } = setup(
      [
        { approvalId: 'apr_bad', kind: 'reminder', number: 1 },
        { approvalId: 'apr_ok', kind: 'escalated', number: 1 },
      ],
      { apr_bad: 'throw', apr_ok: run() },
    );
    expect(await sweeper.sweep()).toBe(1);
    expect([...recorded]).toEqual(['apr_ok:escalated:1']);
    expect(inserted).toHaveLength(2);
    expect(inserted.every((d) => d.eventId === noticeEventIdOf('12'))).toBe(true);
  });

  it('REQ-488: the body is the waiting event again, valid against the outbound contract', () => {
    const body = noticePayload(run(), '1-5', { kind: 'escalated' }, AT);
    expect(WebhookPayload.parse(body)).toEqual({
      type: 'run.waiting_approval',
      timestamp: AT.toISOString(),
      data: {
        run_id: 'run_1',
        workflow_id: 'wf_pay',
        seq: 4,
        from_status: 'running',
        to_status: 'waiting_approval',
        current_node_id: 'gate',
        error_code: null,
        at: AT.toISOString(),
        workspace_id: 'ws_default',
        event_id: '1-5',
        notice: { kind: 'escalated' },
      },
    });
  });
});
