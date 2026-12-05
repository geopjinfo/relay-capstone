import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { ApprovalPolicyRepository, DueExpiry, UnitOfWork } from '@relay/db';
import type { ApprovalService, DecidedApproval } from '../../../src/services/approval-service.js';
import {
  createApprovalExpirySweeper,
  EXPIRY_SOURCE,
} from '../../../src/services/approval-expiry-service.js';
import { fail, ok, type Result } from '../../../src/services/result.js';

type Outcome = 'expired' | 'decided' | 'throw';

const gate = (approvalId: string, at: number): DueExpiry => ({
  approvalId,
  createdAt: new Date(Date.UTC(2026, 11, 5, 0, 0, at)),
});

const expired = (id: string): DecidedApproval => ({
  approval: {
    id,
    runId: 'run_x',
    nodeId: 'finance_gate',
    stepSeq: 2,
    message: 'm',
    status: 'rejected',
    decidedBy: 'approval-expiry',
    decidedAt: new Date(),
    createdAt: new Date(),
    decidedVia: null,
    decidedByUserId: null,
    decidedRole: null,
    comment: null,
    workflowId: 'wf_x',
  },
  runStatus: 'cancelled',
});

/** A scan over `rows` that pages like the repository and drops each gate the expiry ended. */
function setup(rows: DueExpiry[], outcomes: Record<string, Outcome> = {}, batch = 2) {
  const live = [...rows];
  const calls: { id: string; source: unknown }[] = [];
  const policies: Pick<ApprovalPolicyRepository, 'dueExpiries'> = {
    dueExpiries: (limit, after) =>
      Promise.resolve(
        live
          .filter(
            (d) =>
              after === undefined ||
              d.createdAt > after.createdAt ||
              (d.createdAt.getTime() === after.createdAt.getTime() &&
                d.approvalId > after.approvalId),
          )
          .slice(0, limit),
      ),
  };
  const uow: UnitOfWork<{ readonly policies: Pick<ApprovalPolicyRepository, 'dueExpiries'> }> = {
    transaction: (fn) => fn({ policies }),
  };
  const approvals: Pick<ApprovalService, 'expire'> = {
    expire: (id, _log, source): Promise<Result<DecidedApproval>> => {
      calls.push({ id, source });
      const outcome = outcomes[id] ?? 'expired';
      if (outcome === 'throw') return Promise.reject(new Error('database went away'));
      // A failing gate stays due; an expired or decided one leaves the scan.
      live.splice(
        live.findIndex((d) => d.approvalId === id),
        1,
      );
      return Promise.resolve(
        outcome === 'decided'
          ? fail('approval_already_decided', `Approval ${id} is no longer pending`)
          : ok(expired(id)),
      );
    },
  };
  const sweeper = createApprovalExpirySweeper({
    uow,
    approvals,
    everyMs: 60_000,
    batch,
    log: pino({ level: 'silent' }),
  });
  return { sweeper, calls };
}

describe('approval expiry sweeper', () => {
  it('REQ-287: expires every due gate as the system, past one that throws and one already decided', async () => {
    const { sweeper, calls } = setup(
      [gate('apr_a', 1), gate('apr_b', 2), gate('apr_c', 3), gate('apr_d', 4), gate('apr_e', 5)],
      { apr_b: 'throw', apr_c: 'decided' },
    );
    expect(await sweeper.sweep()).toBe(3);
    expect(calls.map((c) => c.id)).toEqual(['apr_a', 'apr_b', 'apr_c', 'apr_d', 'apr_e']);
    expect(calls.every((c) => c.source === EXPIRY_SOURCE)).toBe(true);
    // The gate that threw is found again on the next pass.
    calls.length = 0;
    expect(await sweeper.sweep()).toBe(0);
    expect(calls.map((c) => c.id)).toEqual(['apr_b']);
  });
});
