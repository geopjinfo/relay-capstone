import { useRef, useState, type JSX, type ReactNode } from 'react';
import type { Run, Step } from '@relay/contract';
import type { Decision } from '../api/endpoints.js';
import { useView, type View } from '../app/view.js';
import { useApproval, useInboxDecision } from '../hooks/use-approval-inbox.js';
import type { DecisionOutcome } from '../hooks/use-approvals.js';
import { explainRunError, stepCapPlain } from '../copy/errors.js';
import { Button } from './button.js';
import { DecisionDialog, type DecisionRequest } from './decision-dialog.js';
import { ErrorBanner } from './error-banner.js';
import { CircleX, Hand, Hourglass, ICON, RotateCw, type LucideIcon } from './icons.js';
import { RelativeTime } from './relative-time.js';

type Tone = 'danger' | 'warning' | 'neutral';

// Tinted, with a 2 px rule on the leading edge, as in the app preview (D-2162): the tone
// colours the rule and the tint, the other edges keep the hairline.
const TONE: Record<Tone, string> = {
  danger: 'border-l-danger-solid bg-danger-subtle',
  warning: 'border-l-warning-solid bg-warning-subtle',
  neutral: 'border-l-border-strong bg-subtle',
};

const ICON_TONE: Record<Tone, string> = {
  danger: 'text-danger-text',
  warning: 'text-warning-text',
  neutral: 'text-fg-muted',
};

function Note(props: {
  label: string;
  tone: Tone;
  icon: LucideIcon;
  children: ReactNode;
}): JSX.Element {
  const Icon = props.icon;
  return (
    <div
      role="note"
      aria-label={props.label}
      data-callout={props.tone}
      className={`grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 rounded-control border border-border border-l-2 px-3.5 py-3 text-sm ${TONE[props.tone]}`}
    >
      <Icon {...ICON} size={16} className={`mt-0.5 ${ICON_TONE[props.tone]}`} />
      <div className="grid min-w-0 gap-2">{props.children}</div>
    </div>
  );
}

function outcomeText(outcome: DecisionOutcome, view: View): string | null {
  switch (outcome.kind) {
    case 'decided':
      if (outcome.decision === 'reject') return 'Rejected. The run ends as cancelled.';
      // The Simple view (REQ-359) says when without naming the worker, as the confirm does.
      return view === 'simple'
        ? 'Approved. The run carries on in a moment.'
        : 'Approved. The run continues when a worker picks it up.';
    case 'already_decided':
      return 'Someone already decided this approval.';
    case 'failed':
      return null;
  }
}

/** The gate a waiting run is held at, with Approve and Reject behind a confirm (REQ-245, REQ-247). */
function ApprovalCallout(props: {
  step: Step;
  approvalId: string;
  outcome: DecisionOutcome | null;
  onOutcome: (outcome: DecisionOutcome | null) => void;
}): JSX.Element {
  const { outcome, onOutcome } = props;
  const approval = useApproval(props.approvalId);
  const [request, setRequest] = useState<DecisionRequest | null>(null);
  const decide = useInboxDecision(onOutcome);
  const open = (decision: Decision): void => {
    if (approval.data !== undefined) setRequest({ approval: approval.data, decision });
  };
  const decided = outcome !== null && outcome.kind !== 'failed';
  return (
    <Note label="Waiting for approval" tone="warning" icon={Hand}>
      <p className="m-0">
        Waiting for approval at gate <span className="font-mono">{props.step.node_id}</span> (step{' '}
        {props.step.step_seq}).
      </p>
      {approval.isError && <ErrorBanner error={approval.error} />}
      {!decided && approval.data?.status === 'pending' && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            disabled={decide.isPending}
            onClick={() => {
              open('approve');
            }}
          >
            Approve
          </Button>
          <Button
            variant="destructive"
            disabled={decide.isPending}
            onClick={() => {
              open('reject');
            }}
          >
            Reject
          </Button>
        </div>
      )}
      {outcome?.kind === 'failed' && <ErrorBanner error={outcome.error} />}
      <DecisionDialog
        request={request}
        onCancel={() => {
          setRequest(null);
        }}
        onConfirm={(r, comment) => {
          setRequest(null);
          onOutcome(null);
          decide.mutate({
            approvalId: r.approval.id,
            decision: r.decision,
            comment,
            contextSha256: r.approval.context_sha256,
          });
        }}
      />
    </Note>
  );
}

/**
 * What the reader needs before the timeline (REQ-245): the run's error, once, with the step it
 * came from; or why it waits: an approval gate (decided here), a retry, or a delay.
 */
export function RunCallouts(props: {
  run: Run;
  now: number;
  stepHref: (stepSeq: number) => string;
}): JSX.Element {
  // The decision's outcome lives here, not in the gate's callout: a decision moves the run on,
  // the refetch removes the callout, and the line that says what happened must stay, with focus.
  const [outcome, setOutcome] = useState<DecisionOutcome | null>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const view = useView();
  const text = outcome === null ? null : outcomeText(outcome, view);
  return (
    <>
      <p ref={message} tabIndex={-1} aria-live="polite" className="m-0 text-sm empty:hidden">
        {text}
      </p>
      <Callout
        {...props}
        outcome={outcome}
        onOutcome={(next) => {
          setOutcome(next);
          if (next !== null && next.kind !== 'failed') message.current?.focus();
        }}
      />
    </>
  );
}

function Callout(props: {
  run: Run;
  now: number;
  stepHref: (stepSeq: number) => string;
  outcome: DecisionOutcome | null;
  onOutcome: (outcome: DecisionOutcome | null) => void;
}): JSX.Element | null {
  const { run } = props;
  const steps = [...run.steps].sort((a, b) => b.step_seq - a.step_seq);
  if (run.error !== null) {
    const failed = steps.find((s) => s.node_id === run.error?.node_id && s.status === 'failed');
    return <RunErrorHero run={run} error={run.error} failed={failed} stepHref={props.stepHref} />;
  }
  const gate = steps.find((s) => s.status === 'waiting' && s.approval_id !== null);
  if (run.status === 'waiting_approval' && gate !== undefined && gate.approval_id !== null) {
    return (
      <ApprovalCallout
        key={gate.approval_id}
        step={gate}
        approvalId={gate.approval_id}
        outcome={props.outcome}
        onOutcome={props.onOutcome}
      />
    );
  }
  const retry = steps.find((s) => s.status === 'retry_wait');
  if (retry !== undefined) {
    return (
      <Note label="Retrying" tone="warning" icon={RotateCw}>
        <p className="m-0">
          Step <a href={props.stepHref(retry.step_seq)}>{retry.step_seq}</a> (
          <span className="font-mono">{retry.node_id}</span>) failed attempt {retry.attempt} and
          retries <RelativeTime value={retry.next_attempt_at} now={props.now} empty="soon" />.
        </p>
      </Note>
    );
  }
  const delay = steps.find((s) => s.status === 'waiting' && s.resume_at !== null);
  if (delay !== undefined) {
    return (
      <Note label="Waiting" tone="neutral" icon={Hourglass}>
        <p className="m-0">
          Step <a href={props.stepHref(delay.step_seq)}>{delay.step_seq}</a> (
          <span className="font-mono">{delay.node_id}</span>) waits until{' '}
          <RelativeTime value={delay.resume_at} now={props.now} />.
        </p>
      </Note>
    );
  }
  return null;
}

/**
 * A failed or stopped run's error, once, as the page's lead (REQ-308): what happened, what is
 * safe, what to do and one action, with the code and the engine's message under Technical
 * details. No "retry step": a run is re-run as a new run from the run's actions (REQ-230).
 */
function RunErrorHero(props: {
  run: Run;
  error: NonNullable<Run['error']>;
  failed: Step | undefined;
  stepHref: (stepSeq: number) => string;
}): JSX.Element {
  const { error, failed } = props;
  const entry = explainRunError(error.code);
  let action: JSX.Element | null = null;
  if (entry.action === 'step' && failed !== undefined) {
    action = (
      <a href={props.stepHref(failed.step_seq)}>
        Show step {failed.step_seq} ({failed.node_id})
      </a>
    );
  } else if (entry.action !== 'none') {
    // A run-level code with no failed step (a reclaim cap, an unknown code) still gets a way in.
    action = <a href={`#/workflows/${encodeURIComponent(props.run.workflow_id)}`}>Open workflow</a>;
  }
  return (
    <Note label="Run error" tone="danger" icon={CircleX}>
      <h2 className="m-0 text-base">{entry.title}</h2>
      {error.code === 'max_steps_exceeded' && (
        <p className="m-0">{stepCapPlain(props.run.max_steps)}</p>
      )}
      <p className="m-0">{entry.safe}</p>
      <p className="m-0">{entry.next}</p>
      {action !== null && <p className="m-0">{action}</p>}
      <details>
        <summary>Technical details</summary>
        <p className="m-0 mt-1">
          <span className="font-mono">{error.code}</span>: {error.message}
        </p>
      </details>
    </Note>
  );
}
