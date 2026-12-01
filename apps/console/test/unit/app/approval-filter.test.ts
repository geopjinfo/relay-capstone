import { APPROVAL_STATUSES, MAX_DECISION_COMMENT, type Approval } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_DECISION_FILTERS,
  approvalFilterSearch,
  approvalListStatus,
  parseApprovalFilter,
} from '../../../src/app/approval-filter.js';
import { COMMENT_MAX } from '../../../src/components/decision-dialog.js';
import { nextAfter } from '../../../src/routes/approvals-inbox.js';

const row = (id: string): Approval => ({
  id,
  run_id: `run_${id}`,
  workflow_id: 'wf_expense_approval',
  node_id: 'finance_gate',
  step_seq: 2,
  message: id,
  status: 'pending',
  decided_by: null,
  decided_at: null,
  created_at: '2026-11-30T10:00:00.000Z',
});

describe('approvals inbox filter', () => {
  it('REQ-247: the decision facet lists every status but pending, and the comment bound is the api one', () => {
    expect([...APPROVAL_DECISION_FILTERS]).toEqual(
      APPROVAL_STATUSES.filter((s) => s !== 'pending'),
    );
    expect(COMMENT_MAX).toBe(MAX_DECISION_COMMENT);
  });

  it('REQ-247: the URL round-trips, pending is the default tab, and unknown values are dropped', () => {
    expect(parseApprovalFilter({})).toEqual({ tab: 'pending', decision: null, approval: null });
    const decided = parseApprovalFilter({
      tab: 'decided',
      decision: 'rejected',
      approval: 'apr_1',
    });
    expect(decided).toEqual({ tab: 'decided', decision: 'rejected', approval: 'apr_1' });
    expect(approvalFilterSearch(decided)).toEqual({
      tab: 'decided',
      decision: 'rejected',
      approval: 'apr_1',
    });
    expect(approvalFilterSearch(parseApprovalFilter({ tab: 'pending' }))).toEqual({
      tab: undefined,
      decision: undefined,
      approval: undefined,
    });
    // The facet belongs to the decided tab; nonsense and over-long values are dropped.
    expect(parseApprovalFilter({ decision: 'rejected' }).decision).toBeNull();
    expect(parseApprovalFilter({ tab: 'archive' }).tab).toBe('pending');
    expect(parseApprovalFilter({ tab: 'decided', decision: 'pending' }).decision).toBeNull();
    expect(parseApprovalFilter({ approval: 'a'.repeat(256) }).approval).toBeNull();
  });

  it('REQ-247: each list asks for one status, or none for every decided one', () => {
    expect(approvalListStatus(parseApprovalFilter({}))).toBe('pending');
    expect(approvalListStatus(parseApprovalFilter({ tab: 'decided' }))).toBeNull();
    expect(approvalListStatus(parseApprovalFilter({ tab: 'decided', decision: 'closed' }))).toBe(
      'closed',
    );
  });

  it('REQ-247: after a decision the next row opens, else the one before, else none', () => {
    const rows = [row('a'), row('b'), row('c')];
    expect(nextAfter(rows, 'a')?.id).toBe('b');
    expect(nextAfter(rows, 'c')?.id).toBe('b');
    expect(nextAfter([row('a')], 'a')).toBeNull();
    // Decided from a link the list doesn't hold: the first row opens.
    expect(nextAfter(rows, 'z')?.id).toBe('a');
  });
});
