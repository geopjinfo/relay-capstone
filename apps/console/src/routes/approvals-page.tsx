import { useEffect, useRef, useState, type JSX } from 'react';
import type { Approval } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import type { View } from '../app/view.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { RUN_LABELS } from '../copy/copy.js';
import {
  useDecideApproval,
  usePendingApprovals,
  type DecisionOutcome,
} from '../hooks/use-approvals.js';

function ApprovalRow(props: {
  approval: Approval;
  index: number;
  onOutcome: (o: DecisionOutcome, index: number) => void;
}): JSX.Element {
  const { approval, index, onOutcome } = props;
  const approveRef = useRef<HTMLButtonElement>(null);
  const decide = useDecideApproval(approval.id, (o) => {
    onOutcome(o, index);
  });
  // Disabled while in flight, so a double click sends one request (REQ-034).
  const busy = decide.isPending;
  // A disabled button drops focus; after a failure, give it back so the user can retry.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && decide.isError && document.activeElement === document.body) {
      approveRef.current?.focus();
    }
    wasBusy.current = busy;
  }, [busy, decide.isError]);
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
        <Button
          ref={approveRef}
          data-action="approve"
          disabled={busy}
          onClick={() => {
            decide.mutate('approve');
          }}
        >
          Approve <span className="visually-hidden">{approval.id}</span>
        </Button>{' '}
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() => {
            decide.mutate('reject');
          }}
        >
          Reject <span className="visually-hidden">{approval.id}</span>
        </Button>
      </td>
    </tr>
  );
}

/**
 * The status line after a decision. The Simple view (REQ-359) drops the approval id and the raw
 * run status; the v1 token page and the Developer view keep both.
 */
export function outcomeText(outcome: DecisionOutcome, view: View = 'developer'): string | null {
  if (view === 'simple') return plainOutcome(outcome);
  switch (outcome.kind) {
    case 'decided': {
      if (outcome.decision === 'reject') {
        return `Rejected ${outcome.approvalId}. The run is now ${outcome.response.run_status}.`;
      }
      // The api answers before a worker claims the run, so it often still reads waiting_approval.
      return outcome.response.run_status === 'waiting_approval'
        ? `Approved ${outcome.approvalId}. The run resumes when a worker picks it up.`
        : `Approved ${outcome.approvalId}. The run is now ${outcome.response.run_status}.`;
    }
    case 'already_decided':
      return `${outcome.approvalId} was already decided.`;
    case 'failed':
      return null;
  }
}

function plainOutcome(outcome: DecisionOutcome): string | null {
  switch (outcome.kind) {
    case 'decided': {
      const status = RUN_LABELS[outcome.response.run_status].toLowerCase();
      if (outcome.decision === 'reject') return `Rejected. The run is now ${status}.`;
      return outcome.response.run_status === 'waiting_approval'
        ? 'Approved. The run carries on in a moment.'
        : `Approved. The run is now ${status}.`;
    }
    case 'already_decided':
      return 'Someone already decided this request.';
    case 'failed':
      return null;
  }
}

interface FocusTarget {
  id: string;
  index: number;
  token: number;
}

export function ApprovalsPage(): JSX.Element {
  const approvals = usePendingApprovals();
  const [outcome, setOutcome] = useState<DecisionOutcome | null>(null);
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null);
  const handled = useRef<number | null>(null);
  const ownDecisions = useRef(new Set<string>());
  const tokens = useRef(0);
  const tableRef = useRef<HTMLTableElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const rows = approvals.data;

  // Once the decided row is gone from the list, focus moves to the next pending row (REQ-041).
  // Re-runs on a new target too, so a poll that removed the row first still moves focus.
  useEffect(() => {
    if (focusTarget === null || handled.current === focusTarget.token || rows === undefined) return;
    if (rows.some((a) => a.id === focusTarget.id)) return;
    handled.current = focusTarget.token;
    const buttons = tableRef.current?.querySelectorAll<HTMLButtonElement>(
      'button[data-action="approve"]',
    );
    const next = buttons?.[Math.min(focusTarget.index, (buttons.length || 1) - 1)];
    (next ?? headingRef.current)?.focus();
  }, [rows, focusTarget]);

  const onOutcome = (o: DecisionOutcome, index: number): void => {
    // A second click that slipped through gets our own 409; keep the first answer on screen.
    if (o.kind === 'already_decided' && ownDecisions.current.has(o.approvalId)) return;
    if (o.kind === 'decided') ownDecisions.current.add(o.approvalId);
    setOutcome(o);
    // A failure only moves focus if its refetch drops the row (a timeout after the api committed);
    // otherwise the row gives focus back to its own button.
    tokens.current += 1;
    setFocusTarget({ id: o.approvalId, index, token: tokens.current });
  };

  const message = outcome === null ? null : outcomeText(outcome);
  return (
    <section aria-labelledby="approvals-title">
      <h1 id="approvals-title" ref={headingRef} tabIndex={-1}>
        Pending approvals
      </h1>
      <p role="status">{message}</p>
      {outcome?.kind === 'failed' && <ErrorBanner error={outcome.error} />}
      {approvals.isPending && <Loading />}
      {approvals.isError && <ErrorBanner error={approvals.error} />}
      {rows !== undefined && rows.length === 0 && <p>No pending approvals.</p>}
      {rows !== undefined && rows.length > 0 && (
        <p id="approvals-untrusted">
          Each message is built from the request that started the run, so it can say anything the
          sender wrote. Check the run&apos;s trigger input before you approve.
        </p>
      )}
      {rows !== undefined && rows.length > 0 && (
        <table ref={tableRef} aria-describedby="approvals-untrusted">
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
            {rows.map((a, i) => (
              <ApprovalRow key={a.id} approval={a} index={i} onOutcome={onOutcome} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
