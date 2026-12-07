import { describe, expect, it } from 'vitest';
import type { DecisionLogFilter, ListedApproval, PageKey, UnitOfWork } from '@relay/db';
import { decisionsCsv } from '../../../src/controllers/decision-log-controller.js';
import {
  createDecisionLogService,
  type DecisionLogRepositories,
} from '../../../src/services/decision-log-service.js';
import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';

function decision(id: string): ListedApproval {
  return {
    id,
    runId: 'run_1',
    workflowId: 'wf_1',
    nodeId: 'gate',
    stepSeq: 2,
    message: 'Refund?',
    status: 'approved',
    decidedBy: 'maya',
    decidedAt: new Date('2026-03-01T10:00:00Z'),
    createdAt: new Date('2026-03-01T09:00:00Z'),
    decidedVia: 'session',
    decidedByUserId: 'usr_1',
    decidedRole: 'approver',
    comment: null,
  };
}

function service(matching: number, exportMax: number) {
  const calls: { filter: DecisionLogFilter; limit: number; after?: PageKey }[] = [];
  const audit = fakeAudit();
  const repos: DecisionLogRepositories = {
    approvals: {
      listDecisions(filter, limit, after) {
        calls.push({ filter, limit, ...(after === undefined ? {} : { after }) });
        const rows = Array.from({ length: Math.min(matching, limit) }, (_, i) =>
          decision(`apr_${String(i)}`),
        );
        return Promise.resolve({
          decisions: rows,
          next:
            matching > limit
              ? { createdAt: '2026-03-01T10:00:00.000000Z', id: `apr_${String(limit - 1)}` }
              : null,
        });
      },
    },
    audit,
  };
  const uow: UnitOfWork<DecisionLogRepositories> = { transaction: (fn) => fn(repos) };
  const svc = createDecisionLogService({
    uow,
    workspaceId: 'ws_default',
    pageKey: (createdAt, id) => (id.startsWith('apr_') ? { createdAt, id } : null),
    exportMax,
  });
  return { svc, calls, audit };
}

describe('decisions log service (REQ-371)', () => {
  it('REQ-371: an export past the cap is refused as range_too_large and audits nothing', async () => {
    const { svc, calls, audit } = service(4, 3);
    const res = await svc.export({ outcome: 'approved' }, TEST_SOURCE);
    expect(res).toMatchObject({ ok: false, error: { code: 'range_too_large' } });
    expect(calls[0]?.limit).toBe(3);
    expect(audit.events).toEqual([]);
  });

  it('REQ-371: an export within the cap is audited with its row count and filter, never its rows', async () => {
    const { svc, audit } = service(3, 3);
    const res = await svc.export(
      { decider: 'maya', from: new Date('2026-03-01T00:00:00Z') },
      TEST_SOURCE,
    );
    expect(res.ok && res.value.length).toBe(3);
    expect(audit.events).toEqual([
      expect.objectContaining({
        area: 'approvals',
        action: 'decisions_exported',
        outcome: 'success',
        summary: {
          format: 'csv',
          rows: 3,
          filter: { decider: 'maya', from: '2026-03-01T00:00:00.000Z' },
        },
      }),
    ]);
  });

  it('REQ-371: a page hands back an opaque cursor that round-trips to the same key', async () => {
    const { svc, calls } = service(5, 100);
    const first = await svc.list({}, 2, undefined);
    if (!first.ok || first.value.nextCursor === null) throw new Error('expected a next page');
    await svc.list({}, 2, first.value.nextCursor);
    expect(calls[1]?.after).toEqual({ createdAt: '2026-03-01T10:00:00.000000Z', id: 'apr_1' });
    expect(await svc.list({}, 2, 'garbage')).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('REQ-371: every CSV cell a spreadsheet would read as a formula starts with a quote', () => {
    const csv = decisionsCsv([
      {
        id: 'apr_1',
        run_id: 'run_1',
        workflow_id: '+wf',
        node_id: '@gate',
        step_seq: 2,
        message: '-1',
        status: 'approved',
        decided_by: '=cmd',
        decided_at: '2026-03-01T10:00:00.000Z',
        created_at: '2026-03-01T09:00:00.000Z',
        comment: '\tlead,tab',
      },
    ]);
    const row = csv.split('\r\n')[1];
    expect(row).toBe(
      `apr_1,2026-03-01T10:00:00.000Z,approved,'=cmd,,,,"'\tlead,tab",'+wf,run_1,'@gate,2,'-1,2026-03-01T09:00:00.000Z`,
    );
  });
});
