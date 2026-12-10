import { useEffect, useRef, type JSX } from 'react';
import type { Approval, RedactedDefinition } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { useView } from '../app/view.js';
import type { Decision } from '../api/endpoints.js';
import { useRunStep, useRunSummary } from '../hooks/use-approval-inbox.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { FieldsView } from './fields-view.js';
import { IdCell } from './id-cell.js';
import { JsonView } from './json-view.js';
import { RelativeTime } from './relative-time.js';
import { Skeleton } from './skeleton.js';
import { StatusChip } from './status-chip.js';
import { TechnicalDetails } from './technical-details.js';
import { Time } from './time.js';

const TERM = 'text-fg-muted';
const VALUE = 'm-0 min-w-0';

/** How a decision was made (REQ-214); a demo-token decision carries none of these fields. */
function decidedBy(approval: Approval): string {
  const who = approval.decided_by ?? 'unknown';
  const parts = [approval.decided_via, approval.decided_role].filter(
    (p): p is NonNullable<typeof p> => p !== undefined,
  );
  return parts.length === 0 ? who : `${who} (${parts.join(', ')})`;
}

/** Fields in the Simple view, the escaped JSON in the Developer view; both are text only. */
function Context(props: { value: unknown; label: string; simple: boolean }): JSX.Element {
  return props.simple ? (
    <FieldsView value={props.value} label={props.label} />
  ) : (
    <JsonView value={props.value} label={props.label} />
  );
}

/**
 * What the approver decides on (REQ-247): the run's trigger input and the output of the step
 * that ran just before the gate, read from REQ-227's summary and step routes. Both are untrusted
 * text: escaped JSON in the Developer view, fields in the Simple view (REQ-359). A failed read
 * shows its banner here only, so the decision buttons still work.
 */
function ApprovalContext(props: { approval: Approval }): JSX.Element {
  const { approval } = props;
  const simple = useView() === 'simple';
  const run = useRunSummary(approval.run_id);
  const previousSeq = approval.step_seq > 1 ? approval.step_seq - 1 : null;
  const previous = useRunStep(approval.run_id, previousSeq);
  return (
    <section aria-labelledby="approval-context-title" className="grid gap-2">
      <h3 id="approval-context-title" className="m-0 text-sm">
        Context
      </h3>
      {run.isPending && <Skeleton label="Loading the run..." rows={2} />}
      {run.isError && <ErrorBanner error={run.error} />}
      {run.data !== undefined && (
        <>
          <p className="m-0 flex flex-wrap items-center gap-2 text-sm">
            <span className={TERM}>Run is</span> <StatusChip status={run.data.status} />
          </p>
          <Context value={run.data.input} label="Trigger input" simple={simple} />
        </>
      )}
      {previousSeq === null ? (
        <p className="m-0 text-sm text-fg-muted">The gate is the run&apos;s first step.</p>
      ) : (
        <>
          {previous.isPending && <Skeleton label="Loading the previous step..." rows={2} />}
          {previous.isError && <ErrorBanner error={previous.error} />}
          {previous.data !== undefined && (
            <Context
              simple={simple}
              value={previous.data.output}
              label={`Output of step ${String(previous.data.step_seq)}, ${previous.data.node_id}`}
            />
          )}
        </>
      )}
    </section>
  );
}

/**
 * What a decision does next, in one line (REQ-247): approving runs the gate's `next` step from
 * the run's own definition snapshot, rejecting ends the run as cancelled. Null when the snapshot
 * has no such node, so the pane never guesses.
 */
export function nextStepText(
  definition: RedactedDefinition,
  approval: Pick<Approval, 'node_id' | 'step_seq'>,
  simple: boolean,
): string | null {
  const gate = definition.nodes.find((n) => n.id === approval.node_id);
  if (gate === undefined) return null;
  const reject = 'Reject and the run ends as cancelled.';
  const nextId = gate.next ?? null;
  if (nextId === null) return `Approve and the run finishes here. ${reject}`;
  const next = definition.nodes.find((n) => n.id === nextId);
  if (simple || next === undefined) {
    return `Approve and the run goes on to the step ${nextId}. ${reject}`;
  }
  const seq = String(approval.step_seq + 1);
  return `Approve and the run goes on to ${nextId} (${next.type}) as step ${seq}. ${reject}`;
}

/**
 * One approval in the inbox's detail pane (REQ-247): the message, where it sits, who decided it
 * and the context. A pending one offers Approve (primary) and Reject (destructive); each opens
 * the confirm. Focus moves to the heading when the pane opens on a new approval.
 */
export function ApprovalDetail(props: {
  approval: Approval;
  now: number;
  closeHref: string;
  /** Opens the confirm; offered only while the approval is pending. */
  onDecide: (decision: Decision) => void;
}): JSX.Element {
  const { approval, now, onDecide } = props;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, [approval.id]);
  const pending = approval.status === 'pending';
  const simple = useView() === 'simple';
  const runHref = hrefFor({ name: 'run', runId: approval.run_id });
  const run = useRunSummary(approval.run_id);
  const next =
    pending && run.data !== undefined ? nextStepText(run.data.definition, approval, simple) : null;
  return (
    <aside
      aria-labelledby="approval-detail-title"
      className="grid min-w-0 content-start gap-3 rounded-control border border-border bg-surface p-3"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="approval-detail-title" ref={title} tabIndex={-1} className="m-0 text-base">
          {simple ? 'Approval' : `Approval ${approval.id}`}
        </h2>
        <span className="flex gap-3">
          <a href={hrefFor({ name: 'approval_card', approvalId: approval.id })}>Card view</a>
          <a href={props.closeHref}>Close</a>
        </span>
      </div>
      <p id="approval-detail-untrusted" className="m-0 text-xs text-fg-muted">
        The message is built from the request that started the run, so it can say anything the
        sender wrote. Check the context before you decide.
      </p>
      <blockquote
        aria-describedby="approval-detail-untrusted"
        className="m-0 border-l-2 border-border-strong pl-3 break-words whitespace-pre-wrap"
      >
        {approval.message}
      </blockquote>
      <dl className="m-0 grid gap-x-3 gap-y-1 text-sm min-[360px]:grid-cols-[7rem_minmax(0,1fr)]">
        <dt className={TERM}>Status</dt>
        <dd className={VALUE}>
          <StatusChip status={approval.status} />
        </dd>
        <dt className={TERM}>Workflow</dt>
        <dd className={VALUE}>
          <a href={hrefFor({ name: 'workflow', workflowId: approval.workflow_id })}>
            {approval.workflow_id}
          </a>
        </dd>
        <dt className={TERM}>Run</dt>
        <dd className={VALUE}>
          {simple ? (
            <a href={runHref}>Open the run</a>
          ) : (
            <IdCell id={approval.run_id} href={runHref} />
          )}
        </dd>
        {!simple && (
          <>
            <dt className={TERM}>Gate</dt>
            <dd className={`${VALUE} font-mono text-xs`}>
              {approval.node_id}, step {approval.step_seq}
            </dd>
            {approval.context_sha256 !== undefined && (
              <>
                <dt className={TERM}>Context hash</dt>
                <dd className={`${VALUE} text-xs`}>
                  <IdCell id={approval.context_sha256} copyLabel="Copy context hash" />
                </dd>
              </>
            )}
          </>
        )}
        <dt className={TERM}>{pending ? 'Waiting since' : 'Created'}</dt>
        <dd className={VALUE}>
          <RelativeTime value={approval.created_at} now={now} />
        </dd>
        {approval.status === 'closed' && (
          <>
            <dt className={TERM}>Closed</dt>
            <dd className={VALUE}>
              <Time value={approval.decided_at} /> with its run, undecided
            </dd>
          </>
        )}
        {(approval.status === 'approved' || approval.status === 'rejected') && (
          <>
            <dt className={TERM}>Decided</dt>
            <dd className={VALUE}>
              <Time value={approval.decided_at} />
            </dd>
            <dt className={TERM}>Decided by</dt>
            <dd className={simple ? VALUE : `${VALUE} font-mono text-xs`}>{decidedBy(approval)}</dd>
            {approval.comment !== undefined && (
              <>
                <dt className={TERM}>Comment</dt>
                <dd className={`${VALUE} break-words whitespace-pre-wrap`}>{approval.comment}</dd>
              </>
            )}
          </>
        )}
      </dl>
      {simple && (
        // Simple only: the Developer view shows these in the list above (REQ-359).
        <TechnicalDetails about="approval">
          <dl className="m-0 grid gap-x-3 gap-y-1 text-sm min-[360px]:grid-cols-[7rem_minmax(0,1fr)]">
            <dt className={TERM}>Approval id</dt>
            <dd className={`${VALUE} font-mono text-xs`}>{approval.id}</dd>
            <dt className={TERM}>Run id</dt>
            <dd className={`${VALUE} font-mono text-xs break-all`}>{approval.run_id}</dd>
            <dt className={TERM}>Gate</dt>
            <dd className={`${VALUE} font-mono text-xs`}>
              {approval.node_id}, step {approval.step_seq}
            </dd>
            {approval.context_sha256 !== undefined && (
              <>
                <dt className={TERM}>Context hash</dt>
                <dd className={`${VALUE} text-xs`}>
                  <IdCell id={approval.context_sha256} copyLabel="Copy context hash" />
                </dd>
              </>
            )}
          </dl>
        </TechnicalDetails>
      )}
      {pending && (
        <div className="grid gap-2">
          <div className="flex flex-wrap gap-2">
            <Button
              aria-describedby={next === null ? undefined : 'approval-next-step'}
              onClick={() => {
                onDecide('approve');
              }}
            >
              Approve
            </Button>
            <Button
              variant="destructive"
              aria-describedby={next === null ? undefined : 'approval-next-step'}
              onClick={() => {
                onDecide('reject');
              }}
            >
              Reject
            </Button>
          </div>
          {next !== null && (
            <p id="approval-next-step" className="m-0 text-sm text-fg-muted">
              {next}
            </p>
          )}
        </div>
      )}
      <ApprovalContext approval={approval} />
    </aside>
  );
}
