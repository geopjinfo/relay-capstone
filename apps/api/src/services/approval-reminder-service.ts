import type { ApprovalNotice, WebhookPayload } from '@relay/contract';
import type {
  ApprovalPolicyRepository,
  DerivedDelivery,
  DueNotice,
  NoticeRun,
  UnitOfWork,
  WebhookDeriveRepository,
} from '@relay/db';
import type { Logger } from '../observability/logger.js';
import { deliveryIdOf } from './webhook-deriver.js';

/** The event type a notice repeats, so every channel renders it as the gate it already shows. */
const NOTICE_EVENT_TYPE = 'run.waiting_approval';

/**
 * A notice's delivery event id. Real ones are `<xact id>-<event id>` and no transaction id is
 * below 3, so `1-` can't meet a run event's id under the (endpoint, event) unique key.
 */
export const noticeEventIdOf = (noticeId: string): string => `1-${noticeId}`;

export interface ApprovalReminderSweeperOptions {
  readonly uow: UnitOfWork<{
    readonly policies: Pick<ApprovalPolicyRepository, 'dueNotices' | 'recordNotice' | 'noticeRun'>;
    readonly webhookDerive: WebhookDeriveRepository;
  }>;
  readonly everyMs: number;
  /** Notices per pass; the rest wait for the next one. */
  readonly batch: number;
  readonly log: Logger;
  readonly now?: () => Date;
}

export interface ApprovalReminderSweeper {
  /** One pass: the notices it recorded. */
  sweep(): Promise<number>;
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
}

const noticeOf = (due: DueNotice): ApprovalNotice =>
  due.kind === 'reminder' ? { kind: 'reminder', number: due.number } : { kind: 'escalated' };

/** The body: the gate's own run.waiting_approval event again, marked with why it was resent. */
export function noticePayload(
  run: NoticeRun,
  eventId: string,
  notice: ApprovalNotice,
  at: Date,
): WebhookPayload {
  const iso = at.toISOString();
  return {
    type: NOTICE_EVENT_TYPE,
    timestamp: iso,
    data: {
      run_id: run.runId,
      workflow_id: run.workflowId,
      seq: run.eventSeq,
      from_status: 'running',
      to_status: 'waiting_approval',
      current_node_id: run.currentNodeId,
      error_code: null,
      at: iso,
      workspace_id: run.workspaceId,
      event_id: eventId,
      notice,
    },
  };
}

/**
 * Reminders and escalation notices for waiting gates (REQ-488 part two, D-1572). Each notice is
 * one transaction: record it, then queue a delivery to every enabled endpoint subscribed to
 * run.waiting_approval, so the worker sends it through the same Slack, Teams, email and webhook
 * senders as the gate's first notification. The notice row's unique key means several apis
 * sweeping at once send each notice once; a notice whose transaction fails is due again next pass.
 */
export function createApprovalReminderSweeper(
  opts: ApprovalReminderSweeperOptions,
): ApprovalReminderSweeper {
  const now = opts.now ?? (() => new Date());

  async function sendOne(due: DueNotice): Promise<boolean> {
    try {
      const res = await opts.uow.transaction(async ({ policies, webhookDerive }) => {
        const noticeId = await policies.recordNotice(due.approvalId, due.kind, due.number);
        if (noticeId === undefined) return { ok: true, value: false };
        const run = await policies.noticeRun(due.approvalId);
        // Decided or cancelled since the scan: the row stays, so the notice isn't owed again.
        if (
          run === null ||
          run.approvalStatus !== 'pending' ||
          run.runStatus !== 'waiting_approval'
        )
          return { ok: true, value: true };
        const endpoints = await webhookDerive.activeEndpoints(run.workspaceId);
        const eventId = noticeEventIdOf(noticeId);
        const payload = noticePayload(run, eventId, noticeOf(due), now());
        const deliveries: DerivedDelivery[] = endpoints
          .filter(
            (ep) =>
              ep.eventTypes.includes(NOTICE_EVENT_TYPE) &&
              (ep.workflowId === null || ep.workflowId === run.workflowId),
          )
          .map((ep) => ({
            id: deliveryIdOf(ep.id, eventId),
            endpointId: ep.id,
            eventId,
            eventType: NOTICE_EVENT_TYPE,
            payload,
          }));
        await webhookDerive.insert(run.workspaceId, deliveries);
        return { ok: true, value: true };
      });
      return res.value;
    } catch (err: unknown) {
      // One gate's failure must not stop the others; the notice is still due next pass.
      opts.log.warn({ err, approval_id: due.approvalId, kind: due.kind }, 'approval notice failed');
      return false;
    }
  }

  async function sweep(): Promise<number> {
    const due = await opts.uow.transaction(async ({ policies }) => ({
      ok: true,
      value: await policies.dueNotices(opts.batch),
    }));
    let sent = 0;
    for (const notice of due.value) if (await sendOne(notice)) sent += 1;
    return sent;
  }

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> = Promise.resolve();

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      inFlight = sweep().then(
        () => {
          schedule();
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'approval reminder sweep failed');
          schedule();
        },
      );
    }, opts.everyMs);
  }

  return {
    sweep,
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
