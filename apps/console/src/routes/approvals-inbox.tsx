import { useEffect, useRef, useState, type JSX } from 'react';
import type { Approval } from '@relay/contract';
import {
  APPROVAL_DECISION_FILTERS,
  approvalFilterSearch,
  approvalListStatus,
  type ApprovalFilter,
  type ApprovalTab,
} from '../app/approval-filter.js';
import { stringifySearch } from '../app/search.js';
import { ApprovalDetail } from '../components/approval-detail.js';
import { Button } from '../components/button.js';
import { DecisionDialog, type DecisionRequest } from '../components/decision-dialog.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FacetGroup } from '../components/facet-group.js';
import { Loading } from '../components/loading.js';
import { RelativeTime } from '../components/relative-time.js';
import { StatusChip } from '../components/status-chip.js';
import { useApproval, useApprovalInbox, useInboxDecision } from '../hooks/use-approval-inbox.js';
import type { DecisionOutcome } from '../hooks/use-approvals.js';
import { outcomeText } from './approvals-page.js';

export const pageHref = (filter: ApprovalFilter): string =>
  `#/approvals${stringifySearch({ ...approvalFilterSearch(filter) })}`;

const TAB =
  'rounded-control border border-transparent px-3 py-1 no-underline text-fg hover:bg-hover ' +
  'aria-[current=page]:border-border-strong aria-[current=page]:bg-surface aria-[current=page]:font-medium';
const ROW =
  'grid gap-1 rounded-control border border-border px-3 py-2 no-underline text-fg hover:bg-hover ' +
  'aria-[current=true]:border-primary aria-[current=true]:bg-surface';

const TAB_LABEL: Readonly<Record<ApprovalTab, string>> = {
  pending: 'Pending',
  decided: 'Decided',
};

/** The approval after the one leaving the list, else the one before it, else none. */
export function nextAfter(rows: readonly Approval[], leaving: string): Approval | null {
  const index = rows.findIndex((a) => a.id === leaving);
  if (index === -1) return rows.find((a) => a.id !== leaving) ?? null;
  return rows[index + 1] ?? rows[index - 1] ?? null;
}

function ApprovalRow(props: {
  approval: Approval;
  href: string;
  selected: boolean;
  now: number;
}): JSX.Element {
  const { approval, now } = props;
  return (
    <li>
      <a
        href={props.href}
        className={ROW}
        aria-current={props.selected ? 'true' : undefined}
        data-approval-link={approval.id}
      >
        <span className="line-clamp-2 break-words">{approval.message}</span>
        <span className="flex flex-wrap items-center gap-x-2 text-xs text-fg-muted">
          <span className="font-mono">{approval.workflow_id}</span>
          <span className="font-mono">{approval.node_id}</span>
          {approval.status === 'pending' ? (
            <RelativeTime value={approval.created_at} now={now} />
          ) : (
            <StatusChip status={approval.status} />
          )}
        </span>
      </a>
    </li>
  );
}

/**
 * The approvals inbox for a signed-in session (REQ-247): a list pane with Pending and Decided
 * tabs and a detail pane with the message, the run's context and the decision buttons. The tab,
 * the decision facet and the open approval live in the URL. A decision asks for a confirm with
 * an optional comment, takes the row out of the list at once and opens the next one, moving
 * focus to it. Remounted per tab and facet, so each list is its own query.
 */
export function ApprovalsInbox(props: {
  filter: ApprovalFilter;
  onChange: (filter: ApprovalFilter) => void;
}): JSX.Element {
  const { filter, onChange } = props;
  const inbox = useApprovalInbox(approvalListStatus(filter));
  // Approvals sent but not yet answered stay out of the list, even if a poll lands in between.
  const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
  const rows = inbox.approvals.filter((a) => !sending.has(a.id));
  const listed = filter.approval === null ? null : rows.find((a) => a.id === filter.approval);
  // A link can name an approval this list doesn't hold; read it on its own once the list is in.
  const lookup = useApproval(
    filter.approval !== null && inbox.isSuccess && listed === undefined ? filter.approval : null,
  );
  const selected = listed ?? lookup.data ?? null;
  const [confirming, setConfirming] = useState<DecisionRequest | null>(null);
  const [outcome, setOutcome] = useState<DecisionOutcome | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  const ownDecisions = useRef(new Set<string>());

  // The latest filter, for outcomes that arrive after the page has moved on.
  const latest = useRef(filter);
  useEffect(() => {
    latest.current = filter;
  }, [filter]);

  const decide = useInboxDecision((o) => {
    // A decided approval isn't pending any more, so it stays out; only a failure brings it back.
    if (o.kind === 'failed') {
      setSending((ids) => new Set([...ids].filter((id) => id !== o.approvalId)));
    }
    // A second request that slipped through gets our own 409; keep the first answer.
    if (o.kind === 'already_decided' && ownDecisions.current.has(o.approvalId)) return;
    if (o.kind === 'decided') ownDecisions.current.add(o.approvalId);
    setOutcome(o);
    // The row is back in the list: reopen it, so its error sits beside it.
    if (o.kind === 'failed') onChange({ ...latest.current, approval: o.approvalId });
  });

  // Nothing left to open after a decision: focus goes to the page heading (REQ-041).
  useEffect(() => {
    if (focusHeading.current && filter.approval === null) {
      focusHeading.current = false;
      heading.current?.focus();
    }
  }, [filter.approval]);

  const confirm = (request: DecisionRequest, comment: string | undefined): void => {
    setConfirming(null);
    const next = nextAfter(rows, request.approval.id);
    focusHeading.current = next === null;
    onChange({ ...filter, approval: next?.id ?? null });
    setSending((ids) => new Set([...ids, request.approval.id]));
    decide.mutate({ approvalId: request.approval.id, decision: request.decision, comment });
  };

  const message = outcome === null ? null : outcomeText(outcome);
  const caption =
    filter.tab === 'pending'
      ? 'Pending approvals, oldest first'
      : 'Decided approvals, newest first';
  const closeHref = pageHref({ ...filter, approval: null });

  return (
    <section aria-labelledby="approvals-title">
      <h1 id="approvals-title" ref={heading} tabIndex={-1}>
        Approvals
      </h1>
      <p role="status" className="m-0 mb-2 text-sm">
        {message}
      </p>
      {outcome?.kind === 'failed' && <ErrorBanner error={outcome.error} />}
      <nav aria-label="Approval lists" className="mb-3 flex gap-1">
        {(['pending', 'decided'] as const).map((tab) => (
          <a
            key={tab}
            className={TAB}
            href={pageHref({ tab, decision: null, approval: null })}
            aria-current={filter.tab === tab ? 'page' : undefined}
          >
            {TAB_LABEL[tab]}
          </a>
        ))}
      </nav>
      <div className="grid gap-4 md:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className="grid min-w-0 content-start gap-3">
          {filter.tab === 'decided' && (
            <FacetGroup
              legend="Decision"
              single
              anyLabel="Any decision"
              options={APPROVAL_DECISION_FILTERS.map((v) => ({ value: v, label: v }))}
              selected={filter.decision === null ? [] : [filter.decision]}
              onChange={([decision]) => {
                onChange({ ...filter, decision: decision ?? null, approval: null });
              }}
            />
          )}
          {inbox.isPending && <Loading />}
          {inbox.error !== null && <ErrorBanner error={inbox.error} />}
          {inbox.isSuccess && rows.length === 0 && !inbox.hasMore && (
            <EmptyState
              title={filter.tab === 'pending' ? 'No pending approvals' : 'No decided approvals'}
            >
              {filter.tab === 'pending'
                ? 'When a run reaches an approval step, it waits here for a decision.'
                : 'Approvals someone has decided, or that closed with their run, show here.'}
            </EmptyState>
          )}
          {rows.length > 0 && (
            <ul aria-label={caption} className="m-0 grid list-none gap-2 p-0">
              {rows.map((a) => (
                <ApprovalRow
                  key={a.id}
                  approval={a}
                  href={pageHref({ ...filter, approval: a.id })}
                  selected={a.id === filter.approval}
                  now={inbox.updatedAt}
                />
              ))}
            </ul>
          )}
          {inbox.loadMoreError !== null && <ErrorBanner error={inbox.loadMoreError} />}
          {inbox.hasMore && (
            <Button
              variant="secondary"
              className="justify-self-start"
              onClick={inbox.loadMore}
              disabled={inbox.loadingMore}
            >
              {inbox.loadingMore ? 'Loading more...' : 'Load more'}
            </Button>
          )}
        </div>
        <div className="min-w-0">
          {selected !== null ? (
            <ApprovalDetail
              approval={selected}
              now={inbox.updatedAt}
              closeHref={closeHref}
              onDecide={(decision) => {
                setConfirming({ approval: selected, decision });
              }}
            />
          ) : filter.approval !== null && lookup.isError ? (
            <ErrorBanner error={lookup.error} />
          ) : filter.approval !== null && lookup.isFetching ? (
            <Loading />
          ) : (
            rows.length > 0 && (
              <p className="m-0 text-sm text-fg-muted">
                Pick an approval to see its message and context.
              </p>
            )
          )}
        </div>
      </div>
      <DecisionDialog
        request={confirming}
        onCancel={() => {
          setConfirming(null);
        }}
        onConfirm={confirm}
      />
    </section>
  );
}
