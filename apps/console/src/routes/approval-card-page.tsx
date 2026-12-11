import { useNavigate } from '@tanstack/react-router';
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type JSX,
  type Ref,
  type SyntheticEvent,
} from 'react';
import type { Approval } from '@relay/contract';
import { useAnnounce } from '../app/announcer.js';
import { hrefFor } from '../app/router.js';
import { currentView, useView, type View } from '../app/view.js';
import type { Decision } from '../api/endpoints.js';
import { keyFacts } from '../components/approval-detail.js';
import { Button } from '../components/button.js';
import { COMMENT_MAX } from '../components/decision-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Check, Hand, ICON } from '../components/icons.js';
import { IdCell } from '../components/id-cell.js';
import { RelativeTime } from '../components/relative-time.js';
import { Skeleton } from '../components/skeleton.js';
import { StatusChip } from '../components/status-chip.js';
import { Time } from '../components/time.js';
import {
  useApproval,
  useApprovalInbox,
  useInboxDecision,
  useRunSummary,
} from '../hooks/use-approval-inbox.js';
import type { DecisionOutcome } from '../hooks/use-approvals.js';
import { useSwipeApprove } from '../motion/use-swipe-approve.js';
import { DueChip, PolicyLine } from '../components/approval-sla.js';
import { useApprovalSla, useDecisionMedians } from '../hooks/use-approval-sla.js';
import { outcomeText } from './approvals-page.js';

type Step = 'idle' | Decision;

// The preview's fact rows: term on the left, value on the right, a hairline between (D-2461).
const FACT =
  'flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-border px-3 py-2.5 last:border-b-0';
const TERM = 'text-sm text-fg-muted';
const VALUE = 'min-w-0 text-right text-sm break-words';
// Thumb-sized: 48 px, the REQ-363 floor (the preview draws 52).
const BIG = 'min-h-12 flex-1 text-base';
const REASONS = ['Not within policy', 'Need more information', 'Duplicate'] as const;

const STEP_TEXT: Readonly<Record<Decision, (id: string) => string>> = {
  approve: (id) =>
    `Confirm approving ${id}. The run continues past this gate when a worker picks it up.`,
  reject: (id) =>
    `Rejecting ${id}. Give a reason, then confirm. The run stops here and ends as cancelled.`,
};

// The Simple view (REQ-359) leaves the approval id and the worker out.
const SIMPLE_STEP_TEXT: Readonly<Record<Decision, string>> = {
  approve: 'Confirm approving this request. The run carries on past this step in a moment.',
  reject: 'Give a reason, then confirm rejecting. The run stops here and ends as cancelled.',
};

function stepText(decision: Decision, id: string, view: View): string {
  return view === 'simple' ? SIMPLE_STEP_TEXT[decision] : STEP_TEXT[decision](id);
}

/**
 * The run's status and the trigger input's plain values beside the facts; a failed read leaves
 * them out, not the card. The input is untrusted text, shown as text only.
 */
function RunFacts(props: { runId: string }): JSX.Element | null {
  const run = useRunSummary(props.runId);
  if (run.isPending) {
    return (
      <li className={FACT}>
        <Skeleton label="Loading the run..." rows={1} />
      </li>
    );
  }
  if (run.isError) return null;
  return (
    <>
      <li className={FACT}>
        <span className={TERM}>Run</span>
        <StatusChip status={run.data.status} labelled />
      </li>
      {keyFacts(run.data.input).map((f) => (
        <li key={f.term} className={FACT}>
          <span className={TERM}>{f.term}</span>
          <span className={`${VALUE} font-mono`}>{f.value}</span>
        </li>
      ))}
    </>
  );
}

/** The workflow's name under the chip, once the run is in; its id until then. */
function WorkflowName(props: { runId: string; workflowId: string }): JSX.Element {
  const run = useRunSummary(props.runId);
  return (
    <span className="text-sm text-fg-muted">{run.data?.workflow_name ?? props.workflowId}</span>
  );
}

/** What the card can ask of its decision bar. */
interface BarHandle {
  approve: () => void;
}

/**
 * The decision bar: Reject and Approve at thumb height, then a confirm in their place. It ends
 * the card, which fills the screen, so on a phone it sits at the bottom while staying in the flow and
 * never covers a focused control (D-390, D-881). A reject
 * confirm also takes the reason, which the api stores as the decision comment (REQ-214).
 */
function DecisionBar(props: {
  approval: Approval;
  sending: boolean;
  /** The last failed send for this approval, so the bar starts over when it changes. */
  failure: unknown;
  say: (text: string) => void;
  onConfirm: (decision: Decision, comment: string | undefined) => void;
  /** Lets a swipe on the card ask for the approve confirm, as a tap on Approve does. */
  handle: Ref<BarHandle>;
  /** Told when the bar leaves or returns to its first step, so the swipe is only on there. */
  onIdle: (idle: boolean) => void;
}): JSX.Element {
  const { approval, sending, failure, say, onConfirm, onIdle } = props;
  const view = useView();
  const [step, setStep] = useState<Step>('idle');
  // Follows the bar's whole life, so a bar that goes away mid-confirm hands the swipe back.
  useEffect(() => {
    onIdle(step === 'idle');
    return () => {
      onIdle(true);
    };
  }, [step, onIdle]);
  const [reason, setReason] = useState('');
  const [invalid, setInvalid] = useState(false);
  const approveRef = useRef<HTMLButtonElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  // Where focus goes once the bar has re-rendered for its new step.
  const focusNext = useRef<(() => HTMLElement | null) | null>(null);
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    target?.()?.focus();
  });

  // A failed send puts the bar back at its start, Approve focused, so the person can try again.
  const lastFailure = useRef<unknown>(null);
  useEffect(() => {
    if (failure === null || failure === lastFailure.current) return;
    lastFailure.current = failure;
    setStep('idle');
    setInvalid(false);
    focusNext.current = () => approveRef.current;
  }, [failure]);

  const open = (decision: Decision): void => {
    setStep(decision);
    setInvalid(false);
    say(stepText(decision, approval.id, view));
    focusNext.current = () => (decision === 'reject' ? reasonRef.current : confirmRef.current);
  };
  useImperativeHandle(props.handle, () => ({
    approve: () => {
      if (step === 'idle' && !sending) open('approve');
    },
  }));
  const back = (): void => {
    const from = step;
    setStep('idle');
    setInvalid(false);
    focusNext.current = () => (from === 'reject' ? rejectRef.current : approveRef.current);
  };
  const submitReject = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (sending) return;
    const trimmed = reason.trim();
    if (trimmed === '') {
      setInvalid(true);
      reasonRef.current?.focus();
      return;
    }
    onConfirm('reject', trimmed);
  };

  // A suggestion fills an empty field and adds to a typed reason when it fits, never replacing it.
  const pick = (text: string): void => {
    setReason((typed) => {
      if (typed.trim() === '') return text;
      const joined = `${typed.trimEnd()} ${text}`;
      // Past the comment limit (REQ-214) the api would refuse it; keep what was typed.
      return joined.length > COMMENT_MAX ? typed : joined;
    });
    if (invalid) setInvalid(false);
    reasonRef.current?.focus();
  };

  return (
    <div
      role="group"
      aria-label="Decision"
      className="mt-auto grid gap-2.5 border-t border-border pt-3 pb-[env(safe-area-inset-bottom)]"
    >
      {step === 'idle' && (
        <div className="grid gap-2.5">
          <Button
            ref={approveRef}
            variant="success"
            className={BIG}
            onClick={() => {
              open('approve');
            }}
          >
            Approve
          </Button>
          <Button
            ref={rejectRef}
            variant="destructive"
            className={BIG}
            onClick={() => {
              open('reject');
            }}
          >
            Reject
          </Button>
        </div>
      )}
      {step === 'approve' && (
        <>
          <p className="m-0 text-sm">{stepText('approve', approval.id, view)}</p>
          <div className="flex gap-3">
            <Button variant="secondary" className={BIG} disabled={sending} onClick={back}>
              Back
            </Button>
            <Button
              ref={confirmRef}
              variant="success"
              className={BIG}
              disabled={sending}
              onClick={() => {
                if (!sending) onConfirm('approve', undefined);
              }}
            >
              {sending ? 'Sending...' : 'Confirm approve'}
            </Button>
          </div>
        </>
      )}
      {step === 'reject' && (
        // The preview's bottom sheet, kept in the page flow so it never covers a focused
        // control (D-390); it slides up once unless motion is cut.
        <div
          role="group"
          aria-labelledby="reject-sheet-title"
          className="sheet-up grid gap-3 rounded-control border border-border bg-surface p-4"
        >
          <h2 id="reject-sheet-title" className="m-0 text-sm font-semibold">
            Why are you rejecting it?
          </h2>
          <form noValidate onSubmit={submitReject} className="grid gap-3">
            <p className="m-0 text-sm">Rejecting stops the run here, and it ends as cancelled.</p>
            <div role="group" aria-label="Suggested reasons" className="flex flex-wrap gap-1.5">
              {REASONS.map((text) => (
                <Button
                  key={text}
                  variant="secondary"
                  className="min-h-8 text-sm"
                  disabled={sending}
                  onClick={() => {
                    pick(text);
                  }}
                >
                  {text}
                </Button>
              ))}
            </div>
            <label className="grid gap-1 text-sm">
              Reason (required)
              <textarea
                ref={reasonRef}
                value={reason}
                rows={2}
                maxLength={COMMENT_MAX}
                placeholder="Shown in the run trace"
                aria-invalid={invalid ? 'true' : undefined}
                aria-describedby={invalid ? 'reject-reason-error' : undefined}
                disabled={sending}
                onChange={(e) => {
                  setReason(e.currentTarget.value);
                  if (invalid) setInvalid(false);
                }}
              />
            </label>
            {invalid && (
              <p id="reject-reason-error" className="m-0 text-sm text-danger-text">
                Give a reason to reject.
              </p>
            )}
            <div className="flex gap-3">
              <Button variant="secondary" className={BIG} disabled={sending} onClick={back}>
                Back
              </Button>
              <Button type="submit" variant="destructive" className={BIG} disabled={sending}>
                {sending ? 'Sending...' : 'Confirm reject'}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

/** One approval as a card: the question, the key facts and, while pending, the decision bar. */
function ApprovalCard(props: {
  approvalId: string;
  sending: boolean;
  failure: unknown;
  say: (text: string) => void;
  onConfirm: (approval: Approval, decision: Decision, comment: string | undefined) => void;
  /** Where this approval sits in the pending list, oldest first; null when it isn't there. */
  position: { index: number; total: number } | null;
}): JSX.Element {
  const { approvalId } = props;
  const query = useApproval(approvalId);
  const heading = useRef<HTMLHeadingElement>(null);
  const bar = useRef<BarHandle>(null);
  const surface = useRef<HTMLDivElement>(null);
  // The swipe asks for the approve confirm, so it is off once the bar is on a confirm or the
  // reject reason: a sideways brush there would read as approving.
  const [barIdle, setBarIdle] = useState(true);
  const sla = useApprovalSla();
  const gate = sla?.gates.get(approvalId) ?? null;
  const medians = useDecisionMedians();
  const swipe = useSwipeApprove(surface, {
    enabled: query.data?.status === 'pending' && !props.sending && barIdle,
    onApprove: () => {
      bar.current?.approve();
    },
  });
  const loaded = query.data !== undefined;
  useEffect(() => {
    if (loaded) heading.current?.focus();
  }, [loaded]);

  // Data already on screen wins over a failed re-read, so the bar stays to retry from.
  if (query.data === undefined && query.isError) {
    return (
      <section aria-labelledby="approval-card-title" className="mx-auto grid max-w-xl gap-3">
        <h1 id="approval-card-title" className="m-0">
          Approval {approvalId}
        </h1>
        <ErrorBanner
          error={query.error}
          onRetry={() => {
            void query.refetch();
          }}
        />
        <a href={hrefFor({ name: 'approvals' })}>Back to the approvals inbox</a>
      </section>
    );
  }
  if (query.data === undefined) return <Skeleton label="Loading the approval..." rows={4} />;
  const approval = query.data;
  const pending = approval.status === 'pending';
  return (
    <section
      aria-labelledby="approval-card-title"
      className="mx-auto flex min-h-[calc(100dvh-10rem)] max-w-xl flex-col gap-4"
    >
      <div className="flex items-baseline justify-between gap-3 border-b border-border pb-3">
        <h1
          id="approval-card-title"
          ref={heading}
          tabIndex={-1}
          className="m-0 font-mono text-sm font-medium text-fg-muted"
        >
          Approval {approval.id}
        </h1>
        {/* The id wraps instead, so the position and Inbox never break mid-word on a phone (#554). */}
        <span className="flex shrink-0 items-baseline gap-3 text-sm whitespace-nowrap">
          {props.position !== null && (
            <span className="text-fg-subtle">
              {props.position.index + 1} of {props.position.total} waiting
            </span>
          )}
          <a href={hrefFor({ name: 'approvals' })}>Inbox</a>
        </span>
      </div>
      {props.failure !== null && <ErrorBanner error={props.failure} />}
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-control bg-cat-approval-bg px-2 py-0.5 text-sm text-cat-approval-fg">
          <Hand {...ICON} />
          Approval
        </span>
        {pending && gate !== null && gate.due_at !== null && (
          <DueChip dueAt={gate.due_at} now={sla?.at ?? query.dataUpdatedAt} />
        )}
      </div>
      <div
        data-swipe-zone=""
        // Clip the card as it slides out, with room left for a focus ring at the edges.
        className={
          swipe.active ? 'relative overflow-x-clip [overflow-clip-margin:4px]' : 'relative'
        }
      >
        {swipe.active && (
          // Shown only as the card slides off it; screen readers use the buttons.
          <div
            aria-hidden="true"
            className="absolute inset-0 flex items-center gap-2 rounded-control bg-success-subtle px-4 text-sm font-medium text-success-text"
          >
            <Check {...ICON} />
            {swipe.armed ? 'Release to approve' : 'Swipe right to approve'}
          </div>
        )}
        <div
          ref={surface}
          data-swipe-surface=""
          className={
            swipe.active ? 'relative grid touch-pan-y touch-pinch-zoom gap-4 bg-bg' : 'grid gap-4'
          }
        >
          <figure className="m-0 grid gap-2">
            <WorkflowName runId={approval.run_id} workflowId={approval.workflow_id} />
            <blockquote
              aria-describedby="approval-card-untrusted"
              className="m-0 text-2xl leading-tight font-semibold tracking-tight text-balance break-words whitespace-pre-wrap"
            >
              {approval.message}
            </blockquote>
            <figcaption id="approval-card-untrusted" className="text-xs text-fg-muted">
              Written by whoever started the run, so it can say anything. Check the facts before you
              decide.
            </figcaption>
          </figure>
          <ul
            aria-label="Key facts"
            className="m-0 grid list-none rounded-control border border-border bg-surface p-0"
          >
            <li className={FACT}>
              <span className={TERM}>Workflow</span>
              <a
                className={VALUE}
                href={hrefFor({ name: 'workflow', workflowId: approval.workflow_id })}
              >
                {approval.workflow_id}
              </a>
            </li>
            <RunFacts runId={approval.run_id} />
            <li className={FACT}>
              <span className={TERM}>Gate</span>
              <span className={`${VALUE} font-mono`}>
                {approval.node_id}, step {approval.step_seq}
              </span>
            </li>
            {approval.context_sha256 !== undefined && (
              // What a decision from this card binds to (REQ-383): the api refuses it for any other.
              <li className={FACT}>
                <span className={TERM}>Context hash</span>
                <span className={VALUE}>
                  <IdCell id={approval.context_sha256} copyLabel="Copy context hash" />
                </span>
              </li>
            )}
            <li className={FACT}>
              <span className={TERM}>{pending ? 'Waiting since' : 'Created'}</span>
              <span className={VALUE}>
                <RelativeTime value={approval.created_at} now={query.dataUpdatedAt} />
              </span>
            </li>
            {!pending && (
              <li className={FACT}>
                <span className={TERM}>Outcome</span>
                <span className={`${VALUE} flex flex-wrap items-baseline justify-end gap-x-2`}>
                  <StatusChip status={approval.status} labelled />
                  {approval.status === 'closed' ? (
                    <span>with its run, undecided</span>
                  ) : (
                    <Time value={approval.decided_at} />
                  )}
                </span>
              </li>
            )}
            {!pending && approval.comment !== undefined && (
              <li className={FACT}>
                <span className={TERM}>Comment</span>
                <span className={`${VALUE} whitespace-pre-wrap`}>{approval.comment}</span>
              </li>
            )}
          </ul>
        </div>
      </div>
      {pending && (
        <PolicyLine
          sla={gate}
          medianSeconds={medians?.get(approval.workflow_id) ?? null}
          now={sla?.at ?? query.dataUpdatedAt}
        />
      )}
      {swipe.active && (
        <p aria-hidden="true" className="m-0 text-xs text-fg-subtle">
          Or swipe the card right to approve.
        </p>
      )}
      <a href={hrefFor({ name: 'run', runId: approval.run_id })} className="text-sm">
        Open the run
      </a>
      {pending && (
        <DecisionBar
          handle={bar}
          onIdle={setBarIdle}
          approval={approval}
          sending={props.sending}
          failure={props.failure}
          say={props.say}
          onConfirm={(decision, comment) => {
            props.onConfirm(approval, decision, comment);
          }}
        />
      )}
    </section>
  );
}

/** After the last answer; `listUnknown` when the pending list wasn't in, to pick a next from. */
function CaughtUp(props: { listUnknown: boolean }): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section aria-labelledby="caught-up-title" className="mx-auto grid max-w-xl gap-3">
      <h1 id="caught-up-title" ref={heading} tabIndex={-1} className="m-0">
        {props.listUnknown ? 'Nothing to open next' : 'All caught up'}
      </h1>
      <p className="m-0">
        {props.listUnknown
          ? 'The list of waiting approvals isn’t available, so the inbox is the place to look.'
          : 'No other approvals are waiting.'}
      </p>
      <a href={hrefFor({ name: 'approvals' })}>Back to the approvals inbox</a>
    </section>
  );
}

/** Where an approval sits in the first pending page; null when the page isn't in or lacks it. */
function positionOf(
  rows: readonly Approval[],
  id: string,
  loaded: boolean,
  more: boolean,
): { index: number; total: number } | null {
  const index = loaded ? rows.findIndex((a) => a.id === id) : -1;
  // A total from the first page only would undercount; leave the count out then.
  return index === -1 || more ? null : { index, total: rows.length };
}

/**
 * Keys for the card's announcements. Each line follows the person's own tap, so none may be held
 * back as a repeat; the count is module-wide because the page remounts for every approval.
 */
let said = 0;

/**
 * `#/approve/{id}` (REQ-363): one approval as a card for a phone. Approve and Reject sit in a
 * bottom bar; each takes a second, announced tap to send, and Reject needs a reason. After an
 * answer the oldest pending approval left opens. The shell remounts the page for each address,
 * so announcements go through the console's one live region, which outlives it.
 */
export function ApprovalCardPage(props: { approvalId: string }): JSX.Element {
  const { approvalId } = props;
  const navigate = useNavigate();
  const inbox = useApprovalInbox('pending');
  const announce = useAnnounce();
  const say = (text: string): void => {
    said += 1;
    announce(`approval-card:${String(said)}`, text);
  };
  // A mutation's callbacks outlive the page; once the person has left, an answer moves nothing.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [failures, setFailures] = useState<ReadonlyMap<string, unknown>>(() => new Map());
  const [caughtUp, setCaughtUp] = useState<{ at: string; listUnknown: boolean } | null>(null);
  // The pending list as of the last render, read when an answer lands.
  const rows = useRef(inbox);
  useEffect(() => {
    rows.current = inbox;
  });

  const decide = useInboxDecision((o: DecisionOutcome) => {
    if (!mounted.current) return;
    if (o.kind === 'failed') {
      setFailures((m) => new Map(m).set(o.approvalId, o.error));
      return;
    }
    // Read at answer time, not render time: the callback outlives the render that made it.
    const text = outcomeText(o, currentView());
    if (text !== null) say(text);
    // The first page is oldest first, like the inbox. It was read before this answer, so the
    // approval just decided is still in it.
    const list = rows.current;
    const next = list.isSuccess ? list.approvals.find((a) => a.id !== o.approvalId) : undefined;
    if (next === undefined) {
      setCaughtUp({ at: o.approvalId, listUnknown: !list.isSuccess });
      return;
    }
    void navigate({ to: '/approve/$approvalId', params: { approvalId: next.id } });
  });

  const sending = decide.isPending && decide.variables.approvalId === approvalId;
  return (
    <>
      {caughtUp?.at === approvalId ? (
        <CaughtUp listUnknown={caughtUp.listUnknown} />
      ) : (
        <ApprovalCard
          key={approvalId}
          approvalId={approvalId}
          sending={sending}
          failure={failures.get(approvalId) ?? null}
          say={say}
          position={positionOf(inbox.approvals, approvalId, inbox.isSuccess, inbox.hasMore)}
          onConfirm={(approval, decision, comment) => {
            if (decide.isPending) return;
            setFailures((m) => {
              const copy = new Map(m);
              copy.delete(approval.id);
              return copy;
            });
            decide.mutate({
              approvalId: approval.id,
              decision,
              comment,
              contextSha256: approval.context_sha256,
            });
          }}
        />
      )}
    </>
  );
}
