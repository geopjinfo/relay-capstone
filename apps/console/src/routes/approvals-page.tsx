import { useEffect, useRef, useState, type JSX } from 'react';
import type { Approval } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import {
  useDecideApproval,
  usePendingApprovals,
  type DecisionOutcome,
} from '../hooks/use-approvals.js';

function ApprovalRow(props: {
  approval: Approval;
  onOutcome: (o: DecisionOutcome) => void;
}): JSX.Element {
  const { approval } = props;
  const decide = useDecideApproval(approval.id, props.onOutcome);
  // Disabled while in flight, so a double click sends one request (REQ-034).
  const busy = decide.isPending;
  return (
    <tr>
      <td>{approval.id}</td>
      <td>
        <a href={hrefFor({ name: 'run', runId: approval.run_id })}>{approval.run_id}</a>
      </td>
      <td>{approval.workflow_id}</td>
      <td>{approval.message}</td>
      <td>
        <Time value={approval.created_at} />
      </td>
      <td>
        <button
          type="button"
          data-action="approve"
          disabled={busy}
          onClick={() => {
            decide.mutate('approve');
          }}
        >
          Approve <span className="visually-hidden">{approval.id}</span>
        </button>{' '}
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            decide.mutate('reject');
          }}
        >
          Reject <span className="visually-hidden">{approval.id}</span>
        </button>
      </td>
    </tr>
  );
}

function outcomeText(outcome: DecisionOutcome): string | null {
  switch (outcome.kind) {
    case 'decided': {
      const verb = outcome.decision === 'approve' ? 'Approved' : 'Rejected';
      return `${verb} ${outcome.approvalId}. The run is now ${outcome.response.run_status}.`;
    }
    case 'already_decided':
      return `${outcome.approvalId} was already decided. The list has been refreshed.`;
    case 'failed':
      return null;
  }
}

export function ApprovalsPage(): JSX.Element {
  const approvals = usePendingApprovals();
  const [outcome, setOutcome] = useState<DecisionOutcome | null>(null);
  // A ref, not state: it only tells the next list render where focus goes.
  const focusFrom = useRef<{ id: string; index: number } | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const rows = approvals.data;

  // Once the decided row has left the list, focus moves to the next pending row (REQ-041).
  useEffect(() => {
    const from = focusFrom.current;
    if (from === null || rows === undefined) return;
    if (rows.some((a) => a.id === from.id)) return;
    const buttons = tableRef.current?.querySelectorAll<HTMLButtonElement>(
      'button[data-action="approve"]',
    );
    const next = buttons?.[Math.min(from.index, (buttons.length || 1) - 1)];
    (next ?? headingRef.current)?.focus();
    focusFrom.current = null;
  }, [rows]);

  const onOutcome = (o: DecisionOutcome): void => {
    setOutcome(o);
    if (o.kind === 'failed') return;
    const index = rows?.findIndex((a) => a.id === o.approvalId) ?? -1;
    focusFrom.current = { id: o.approvalId, index: Math.max(index, 0) };
  };

  const message = outcome === null ? null : outcomeText(outcome);
  return (
    <section aria-labelledby="approvals-title">
      <h2 id="approvals-title" ref={headingRef} tabIndex={-1}>
        Pending approvals
      </h2>
      <p role="status">{message}</p>
      {outcome?.kind === 'failed' && <ErrorBanner error={outcome.error} />}
      {approvals.isPending && <Loading />}
      {approvals.isError && <ErrorBanner error={approvals.error} />}
      {rows !== undefined && rows.length === 0 && <p>No pending approvals.</p>}
      {rows !== undefined && rows.length > 0 && (
        <table ref={tableRef}>
          <thead>
            <tr>
              <th scope="col">Approval</th>
              <th scope="col">Run</th>
              <th scope="col">Workflow</th>
              <th scope="col">Message</th>
              <th scope="col">Created</th>
              <th scope="col">Decision</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <ApprovalRow key={a.id} approval={a} onOutcome={onOutcome} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
