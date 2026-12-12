import { useEffect, useRef, type JSX } from 'react';
import type { Approval, RedactedDefinition } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { useView } from '../app/view.js';
import type { Decision } from '../api/endpoints.js';
import { useRunStep, useRunSummary } from '../hooks/use-approval-inbox.js';
import { useApprovalSla, useDecisionMedians } from '../hooks/use-approval-sla.js';
import { DueChip, PolicyLine } from './approval-sla.js';
import { Button } from './button.js';
import { FactStrip } from './fact-strip.js';
import { Check, Hand, ICON, X } from './icons.js';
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
// The preview's large decision buttons: 44 px, a size up from the page's own.
const DECIDE = 'min-h-11 text-base max-md:flex-1';

/** How a decision was made (REQ-214); a demo-token decision carries none of these fields. */
function decidedBy(approval: Approval): string {
  const who = approval.decided_by ?? 'unknown';
  const parts = [approval.decided_via, approval.decided_role].filter(
    (p): p is NonNullable<typeof p> => p !== undefined,
  );
  return parts.length === 0 ? who : `${who} (${parts.join(', ')})`;
}

// A condition step's output is `{ result: boolean }`; "Result: Yes" said nothing to reviewers (#786).
const CONDITION_OUTPUT = { type: 'object', properties: { result: { title: 'Condition met' } } };

/** Fields in the Simple view, the escaped JSON in the Developer view; both are text only. */
function Context(props: {
  value: unknown;
  label: string;
  simple: boolean;
  schema?: unknown;
}): JSX.Element {
  return props.simple ? (
    <FieldsView value={props.value} schema={props.schema} label={props.label} />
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
    <section aria-labelledby="approval-context-title" className="grid gap-3">
      <h3 id="approval-context-title" className="m-0 label-caps text-fg-muted">
        Context
      </h3>
      {run.isPending && <Skeleton label="Loading the run..." rows={2} />}
      {run.isError && <ErrorBanner error={run.error} />}
      {run.data !== undefined && (
        <div className="grid gap-2">
          <p className="m-0 flex flex-wrap items-center gap-2 text-sm">
            <span className="label-caps text-fg-muted">What came in</span>
            <span className="ml-auto flex items-center gap-2">
              <span className={TERM}>Run is</span> <StatusChip status={run.data.status} labelled />
            </span>
          </p>
          <Context value={run.data.input} label="Trigger input" simple={simple} />
        </div>
      )}
      {previousSeq === null ? (
        <p className="m-0 text-sm text-fg-muted">The gate is the run&apos;s first step.</p>
      ) : (
        <>
          {previous.isPending && <Skeleton label="Loading the previous step..." rows={2} />}
          {previous.isError && <ErrorBanner error={previous.error} />}
          {previous.data !== undefined && (
            <div className="grid gap-2">
              <p className="m-0 label-caps text-fg-muted">
                {previousLabel(previous.data.type, previous.data.status)}
              </p>
              <Context
                simple={simple}
                {...(previous.data.type === 'condition' ? { schema: CONDITION_OUTPUT } : {})}
                value={previous.data.output}
                label={`Output of step ${String(previous.data.step_seq)}, ${previous.data.node_id}`}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * The label over the step before the gate. An AI step only succeeds once its answer passes its
 * output schema (engine rule 7), so a succeeded one is marked as checked; nothing else is.
 */
function previousLabel(type: string, status: string): string {
  return type === 'ai' && status === 'succeeded'
    ? 'AI check, passed its output schema'
    : 'Step before the gate';
}

const FACT_MAX = 80;

/** Cut by code point, so an emoji at the edge isn't split into a broken half. */
function cut(text: string): string {
  const points = Array.from(text);
  return points.length > FACT_MAX ? `${points.slice(0, FACT_MAX - 1).join('')}…` : text;
}

/**
 * The trigger input's first four top-level text, number or true/false values, as the preview's
 * key facts. Nested values stay in the full input below. Untrusted text, shown as text only and
 * cut at 80 characters (keys too) so one long entry can't push the decision bar off the screen.
 */
export function keyFacts(input: unknown): { term: string; value: string }[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return [];
  const out: { term: string; value: string }[] = [];
  for (const [term, raw] of Object.entries(input)) {
    if (out.length === 4) break;
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') continue;
    out.push({ term: cut(term), value: cut(String(raw)) });
  }
  return out;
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
  const facts = run.data === undefined ? [] : keyFacts(run.data.input);
  const sla = useApprovalSla();
  const gate = sla?.gates.get(approval.id) ?? null;
  const median = useDecisionMedians()?.get(approval.workflow_id) ?? null;
  return (
    <aside aria-labelledby="approval-detail-title" className="grid min-w-0 content-start">
      <div className="grid gap-4 p-6 max-md:p-4">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2
            id="approval-detail-title"
            ref={title}
            tabIndex={-1}
            className="m-0 font-mono text-xs font-normal text-fg-muted"
          >
            {simple ? 'Approval' : `Approval ${approval.id}`}
          </h2>
          <span className="ml-auto flex gap-3 text-sm">
            <a href={hrefFor({ name: 'approval_card', approvalId: approval.id })}>Card view</a>
            <a href={props.closeHref}>Close</a>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-workflow-chip=""
            className="inline-flex items-center gap-1.5 rounded-control bg-cat-approval-bg px-2 py-0.5 text-sm text-cat-approval-fg"
          >
            <Hand {...ICON} />
            {run.data?.workflow_name ?? 'Approval'}
          </span>
          {pending && (
            <span
              data-wait=""
              className="rounded-control bg-subtle px-1.5 font-mono text-xs leading-5 text-fg-muted"
            >
              waiting <RelativeTime value={approval.created_at} now={now} />
            </span>
          )}
          {pending && gate !== null && gate.due_at !== null && (
            <DueChip dueAt={gate.due_at} now={sla?.at ?? now} />
          )}
        </div>
        <div className="grid gap-1.5">
          <blockquote
            aria-describedby="approval-detail-untrusted"
            className="m-0 text-2xl leading-tight font-semibold tracking-tight text-balance break-words whitespace-pre-wrap max-md:text-xl"
          >
            {approval.message}
          </blockquote>
          <p id="approval-detail-untrusted" className="m-0 text-xs text-fg-muted">
            The message is built from the request that started the run, so it can say anything the
            sender wrote. Check the context before you decide.
          </p>
        </div>
        {facts.length > 0 && (
          <div role="group" aria-label="Key facts">
            <FactStrip facts={facts.map((f) => ({ term: f.term, value: f.value, mono: true }))} />
          </div>
        )}
        {pending && <PolicyLine sla={gate} medianSeconds={median} now={sla?.at ?? now} />}
        <dl className="m-0 grid gap-x-4 gap-y-1.5 text-sm min-[360px]:grid-cols-[7rem_minmax(0,1fr)]">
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
              <dd className={simple ? VALUE : `${VALUE} font-mono text-xs`}>
                {decidedBy(approval)}
              </dd>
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
      </div>
      {pending && (
        <div
          role="group"
          aria-label="Decision"
          className="grid gap-2 border-y border-border bg-bg px-6 py-3.5 max-md:px-4"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="success"
              className={DECIDE}
              aria-describedby={next === null ? undefined : 'approval-next-step'}
              onClick={() => {
                onDecide('approve');
              }}
            >
              <Check {...ICON} />
              Approve
            </Button>
            <Button
              variant="destructive"
              className={DECIDE}
              aria-describedby={next === null ? undefined : 'approval-next-step'}
              onClick={() => {
                onDecide('reject');
              }}
            >
              <X {...ICON} />
              Reject
            </Button>
            <span className="ml-auto text-xs text-fg-subtle max-md:ml-0 max-md:basis-full">
              {simple
                ? 'One decision only.'
                : `Bound to run ${approval.run_id}, step ${String(approval.step_seq)}. One decision only.`}
            </span>
          </div>
          {next !== null && (
            <p id="approval-next-step" className="m-0 text-sm text-fg-muted">
              {next}
            </p>
          )}
        </div>
      )}
      <div className="p-6 max-md:p-4">
        <ApprovalContext approval={approval} />
      </div>
    </aside>
  );
}
