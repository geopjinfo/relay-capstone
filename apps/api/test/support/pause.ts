import { sql, type Kysely } from 'kysely';
import { createRepositories, createUnitOfWork, type Database } from '@relay/db';

/**
 * Drives a queued run to the approval pause the way the worker's checkpoint does (SAD 9d):
 * claim, then one transaction writes the `waiting` gate step and the `pending` approval, sets the
 * run `waiting_approval` and parks the job. The api tests need the paused state, not the worker.
 */
export async function pauseAtApproval(
  db: Kysely<Database>,
  runId: string,
  opts: { readonly approvalId: string; readonly nodeId?: string; readonly stepSeq?: number },
): Promise<void> {
  const uow = createUnitOfWork(db, createRepositories);
  const nodeId = opts.nodeId ?? 'finance_gate';
  const stepSeq = opts.stepSeq ?? 1;
  // No worker runs in these tests, so earlier runs (an approved one goes ready) are pushed out
  // of the way to make this claim take the target run.
  await db
    .updateTable('jobs')
    .set({ run_at: sql<Date>`now() + interval '1 day'` })
    .where('run_id', '<>', runId)
    .where('state', '=', 'ready')
    .execute();
  const claimed = await uow.transaction(async (r) => ({
    ok: true,
    claim: await r.jobs.claimNext('test-worker', 30_000),
  }));
  const lease = claimed.claim?.lease;
  if (lease?.runId !== runId) throw new Error(`claimed ${lease?.runId ?? 'nothing'}, not ${runId}`);
  await uow.transaction(async (r) => {
    await r.jobs.fence(lease);
    await r.steps.write(lease, {
      stepSeq,
      nodeId,
      nodeType: 'approval',
      status: 'waiting',
      attempt: 1,
    });
    await r.approvals.insertPending(lease, {
      id: opts.approvalId,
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
    return { ok: true };
  });
}
