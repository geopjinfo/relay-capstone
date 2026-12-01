import type { ApprovalStatus } from '@relay/contract';

/*
 * The approvals inbox as it sits in the URL (REQ-247): `#/approvals?tab=decided&decision=
 * rejected&approval=apr_x`. Pending is the default tab, so it isn't written. The decision facet
 * belongs to the decided tab and is dropped on the pending one. Unknown values are dropped. The
 * list mirrors the contract's without importing it at runtime; a unit test holds them equal.
 */

export const APPROVAL_TABS = ['pending', 'decided'] as const;
export type ApprovalTab = (typeof APPROVAL_TABS)[number];

/** Every status but pending, in the contract's order. */
export const APPROVAL_DECISION_FILTERS = [
  'approved',
  'rejected',
  'closed',
] as const satisfies readonly Exclude<ApprovalStatus, 'pending'>[];
export type ApprovalDecisionFilter = (typeof APPROVAL_DECISION_FILTERS)[number];

export interface ApprovalFilter {
  tab: ApprovalTab;
  /** One decided status, or null for all three. Always null on the pending tab. */
  decision: ApprovalDecisionFilter | null;
  /** The approval open in the detail pane. */
  approval: string | null;
}

export interface ApprovalsSearchText {
  tab?: string | undefined;
  decision?: string | undefined;
  approval?: string | undefined;
}

function oneOf<T extends string>(list: readonly T[], value: string | undefined): T | null {
  return list.find((v) => v === value) ?? null;
}

/** Approval ids are short opaque strings; anything longer can't name one. */
const APPROVAL_ID_MAX = 255;

export function parseApprovalFilter(search: ApprovalsSearchText): ApprovalFilter {
  const tab = oneOf(APPROVAL_TABS, search.tab) ?? 'pending';
  const approval = search.approval ?? '';
  return {
    tab,
    decision: tab === 'decided' ? oneOf(APPROVAL_DECISION_FILTERS, search.decision) : null,
    approval: approval === '' || approval.length > APPROVAL_ID_MAX ? null : approval,
  };
}

export function approvalFilterSearch(filter: ApprovalFilter): ApprovalsSearchText {
  return {
    tab: filter.tab === 'pending' ? undefined : filter.tab,
    decision: filter.decision ?? undefined,
    approval: filter.approval ?? undefined,
  };
}

/** The status the list call sends: one status, or none for every decided one. */
export function approvalListStatus(filter: ApprovalFilter): ApprovalStatus | null {
  return filter.tab === 'pending' ? 'pending' : filter.decision;
}
