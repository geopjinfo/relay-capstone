import { sql, type Kysely } from 'kysely';
import {
  createRepositories,
  createUnitOfWork,
  type Database,
  type Repositories,
  type StepWrite,
} from '@relay/db';
import type { Lease } from '@relay/engine';

/** What this stand-in can park on, so a run that needs a sub-workflow step is claimable (REQ-285). */
const CLAIM_FEATURES = ['call_workflow_step'];

/**
 * Worker-side states for api tests, written the way the worker's checkpoints write them, so
 * the api is tested against real rows without running a worker.
 */

export function worker(db: Kysely<Database>) {
  const uow = createUnitOfWork(db, createRepositories);
  const checkpoint = (lease: Lease, fn: (r: Repositories) => Promise<void>) =>
    uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      await fn(r);
      return { ok: true };
    });

  return {
    /** Claims `runId`. Other claimable jobs are pushed a day out first, so the claim takes this one. */
    async claim(runId: string): Promise<Lease> {
      await db
        .updateTable('jobs')
        .set({ run_at: sql<Date>`now() + interval '1 day'` })
        .where('run_id', '<>', runId)
        .where('state', '=', 'ready')
        .execute();
      // An expired lease is claimable too (recovery is the normal claim), so renew others.
      await db
        .updateTable('jobs')
        .set({ lease_expires_at: sql<Date>`now() + interval '1 day'` })
        .where('run_id', '<>', runId)
        .where('state', '=', 'leased')
        .execute();
      const claimed = await uow.transaction(async (r) => ({
        ok: true,
        claim: await r.jobs.claimNext('test-worker', 30_000, CLAIM_FEATURES),
      }));
      const lease = claimed.claim?.lease;
      if (lease?.runId !== runId) {
        throw new Error(`claimed ${lease?.runId ?? 'nothing'}, not ${runId}`);
      }
      return lease;
    },

    /** Any step row, counted, then the lease released due now: for trace reads. */
    step: (lease: Lease, step: StepWrite, addTokens = 0) =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, step);
        await r.runs.advance(lease, { countStep: true, currentNodeId: step.nodeId, addTokens });
      }),

    /** The approval pause (SAD 9d): waiting gate step, pending approval, parked job. */
    pause: (lease: Lease, approvalId: string, nodeId = 'finance_gate', stepSeq = 1) =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, {
          stepSeq,
          nodeId,
          nodeType: 'approval',
          status: 'waiting',
          attempt: 1,
        });
        await r.approvals.insertPending(lease, {
          id: approvalId,
          nodeId,
          stepSeq,
          message: 'Expense of $250 from dev1@example.com: Ticket',
        });
        await r.runs.advance(lease, {
          countStep: true,
          currentNodeId: nodeId,
          status: 'waiting_approval',
        });
        await r.jobs.park(lease);
      }),

    /** A delay (9f): `waiting` with resume_at, job ready at that time, lease released. */
    delay: (lease: Lease, ms: number) =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, {
          stepSeq: 1,
          nodeId: 'wait',
          nodeType: 'delay',
          status: 'waiting',
          attempt: 1,
          resumeAfterMs: ms,
        });
        await r.runs.advance(lease, { countStep: true, currentNodeId: 'wait' });
        await r.jobs.release(lease, ms);
      }),

    /** A wait_event park (REQ-284): `waiting`, a pending waitpoint, job ready at its deadline. */
    waitEvent: (lease: Lease, ms: number, key = 'ord_1') =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, {
          stepSeq: 1,
          nodeId: 'wait',
          nodeType: 'wait_event',
          status: 'waiting',
          attempt: 1,
          resumeAfterMs: ms,
        });
        await r.waitpoints.insertPending(lease, {
          id: `wpt_${lease.runId}`,
          nodeId: 'wait',
          stepSeq: 1,
          event: 'customer.reply',
          key,
          timeoutMs: ms,
        });
        await r.runs.advance(lease, { countStep: true, currentNodeId: 'wait' });
        await r.jobs.release(lease, ms);
      }),

    /** A persisted retry (9b): `retry_wait`, job ready at the next attempt, lease released. */
    retryWait: (lease: Lease, ms: number) =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, {
          stepSeq: 1,
          nodeId: 'send',
          nodeType: 'notify',
          status: 'retry_wait',
          attempt: 1,
          idempotencyKey: `${lease.runId}:1`,
          nextAttemptAfterMs: ms,
          error: { code: 'upstream_unavailable', message: '503' },
        });
        await r.runs.advance(lease, { countStep: true, currentNodeId: 'send' });
        await r.jobs.release(lease, ms);
      }),

    /** A `dispatching` row left open by a drain abort or a poison release: job ready, later. */
    releasedDispatching: (lease: Lease, ms: number) =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, {
          stepSeq: 1,
          nodeId: 'send',
          nodeType: 'notify',
          status: 'dispatching',
          attempt: 1,
          idempotencyKey: `${lease.runId}:1`,
        });
        await r.runs.advance(lease, { countStep: true, currentNodeId: 'send' });
        await r.jobs.release(lease, ms);
      }),

    /** A call_workflow park (REQ-285): `waiting`, a pending child_run waitpoint, job at its deadline. */
    callWorkflow: (lease: Lease, workflowId: string, input: object, ms = 60_000) =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, {
          stepSeq: 1,
          nodeId: 'call',
          nodeType: 'call_workflow',
          status: 'waiting',
          attempt: 1,
          resumeAfterMs: ms,
        });
        await r.waitpoints.insertPending(lease, {
          id: `wpt_${lease.runId}`,
          nodeId: 'call',
          stepSeq: 1,
          event: 'relay:child_run',
          key: workflowId,
          timeoutMs: ms,
          child: { workflowId, input },
        });
        await r.runs.advance(lease, { countStep: true, currentNodeId: 'call' });
        await r.jobs.release(lease, ms);
      }),

    /** A run's one step and its end, as the worker's last checkpoint writes them. */
    end: (lease: Lease, status: 'succeeded' | 'failed', output: unknown = { ok: true }) =>
      checkpoint(lease, async (r) => {
        await r.steps.write(lease, {
          stepSeq: 1,
          nodeId: 'only',
          nodeType: 'notify',
          status,
          attempt: 1,
          ...(status === 'succeeded'
            ? { output }
            : { error: { code: 'upstream_http', message: '500 from the vendor' } }),
        });
        await r.runs.advance(lease, {
          countStep: true,
          currentNodeId: 'only',
          status,
          ...(status === 'failed'
            ? { error: { code: 'upstream_http', message: '500 from the vendor', node_id: 'only' } }
            : {}),
        });
        await r.jobs.finish(lease);
      }),
  };
}

/** Drives a queued run to the approval pause, as the worker's checkpoint does (SAD 9d). */
export async function pauseAtApproval(
  db: Kysely<Database>,
  runId: string,
  opts: { readonly approvalId: string; readonly nodeId?: string; readonly stepSeq?: number },
): Promise<void> {
  const w = worker(db);
  await w.pause(await w.claim(runId), opts.approvalId, opts.nodeId, opts.stepSeq);
}
