import { useId, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { formatMicros } from '../app/ai-request-filter.js';
import {
  AI_CALLS_PER_STEP,
  estimatePublish,
  formatSpan,
  type CallPrice,
} from './publish-estimate.js';

/**
 * Where the cost line stands (part two): left out where the api books no spend, else the
 * ledger's read of this workflow's last 30 days, still loading, failed, or with nothing priced.
 */
export type PublishCost =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'none' }
  | { readonly kind: 'priced'; readonly price: CallPrice };

const NUMBER = new Intl.NumberFormat('en-US');
const count = (n: number, one: string, many: string): string =>
  `${NUMBER.format(n)} ${n === 1 ? one : many}`;

/**
 * The publish dialog's estimate (REQ-373): the most one run of this definition can take, from
 * the definition alone, so it shows before anything is saved. Part two adds the AI cost, priced
 * from the calls this workflow booked in the last 30 days.
 */
export function PublishEstimate(props: {
  definition: WorkflowDefinition;
  /** RELAY_ENFORCE_LIMITS: the timeout and AI token caps stop a run, not just get recorded. */
  limitsEnforced: boolean;
  /** The api's ENGINE_MAX_STEPS_CEILING; left out while the flags load or an older api omits it. */
  stepCeiling?: number;
  /** Left out, there's no AI cost line: the api books no spend here. */
  cost?: PublishCost;
}): JSX.Element {
  const { limits } = props.definition;
  const headingId = useId();
  const price = props.cost?.kind === 'priced' ? props.cost.price : undefined;
  const e = estimatePublish(props.definition, price, props.stepCeiling);
  const cap = e.cap;
  const aiCost = costLine(props.cost, e);
  const steps = e.loops
    ? `Up to ${NUMBER.format(cap)}, the step cap: a loop can repeat until the run stops there.`
    : e.overCap
      ? `The longest path is longer than the step cap of ${NUMBER.format(cap)}, so a run that takes it fails at the cap.`
      : `Up to ${NUMBER.format(e.steps)} (the cap is ${NUMBER.format(cap)}).`;
  const ai =
    e.aiSteps === 0
      ? 'None.'
      : e.aiCalls === null
        ? `${count(e.aiSteps, 'AI step', 'AI steps')} a pass, up to ${String(AI_CALLS_PER_STEP)} calls each; a loop repeats them.`
        : `Up to ${count(e.aiCalls, 'call', 'calls')}: ${count(e.aiSteps, 'AI step', 'AI steps')}, each with one repair.`;
  const approvals =
    e.approvals === 0
      ? 'None.'
      : e.loops
        ? `${count(e.approvals, 'approval', 'approvals')} a pass, each waiting for a person; a loop repeats them.`
        : `Up to ${count(e.approvals, 'approval', 'approvals')}, each waiting for a person.`;
  const fixed = e.delaySeconds > 0 ? formatSpan(e.delaySeconds) : null;
  const delays =
    fixed === null && !e.delayUnknown
      ? 'None.'
      : [
          fixed === null ? null : `${fixed}${e.loops ? ' a pass' : ''}`,
          e.delayUnknown ? 'some set when the run starts' : null,
        ]
          .filter((p) => p !== null)
          .join(', plus ')
          .replace(/^./, (c) => c.toUpperCase()) + '.';
  // Without RELAY_ENFORCE_LIMITS the engine only records these two, and publish warns so.
  const recorded = [
    ...(limits.timeout_seconds === undefined
      ? []
      : [`${formatSpan(limits.timeout_seconds)} to finish`]),
    ...(limits.max_ai_tokens === undefined
      ? []
      : [count(limits.max_ai_tokens, 'AI token', 'AI tokens')]),
  ];
  const caps =
    count(cap, 'step', 'steps') +
    (cap < limits.max_steps
      ? ` (the lowest ceiling of the api and its live workers; the workflow sets ${NUMBER.format(limits.max_steps)})`
      : '') +
    (recorded.length === 0
      ? ''
      : props.limitsEnforced
        ? `, ${recorded.join(', ')}`
        : `. Recorded, not enforced yet: ${recorded.join(', ')}`);
  return (
    <section aria-labelledby={headingId} className="grid gap-1 text-sm">
      <h3 id={headingId} className="m-0 text-sm">
        The most one run can take
      </h3>
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        <dt className="text-fg-muted">Steps</dt>
        <dd className="m-0">{steps}</dd>
        <dt className="text-fg-muted">AI calls</dt>
        <dd className="m-0">{ai}</dd>
        {aiCost !== null && (
          <>
            <dt className="text-fg-muted">AI cost</dt>
            <dd className="m-0">{aiCost}</dd>
          </>
        )}
        <dt className="text-fg-muted">Approvals</dt>
        <dd className="m-0">{approvals}</dd>
        <dt className="text-fg-muted">Delays</dt>
        <dd className="m-0">{delays}</dd>
        <dt className="text-fg-muted">Caps</dt>
        <dd className="m-0">{`${caps}.`}</dd>
      </dl>
    </section>
  );
}

function costLine(
  cost: PublishCost | undefined,
  e: ReturnType<typeof estimatePublish>,
): string | null {
  if (cost === undefined) return null;
  if (e.aiSteps === 0) return 'None.';
  if (cost.kind === 'loading') return "Reading what this workflow's AI calls cost…";
  if (cost.kind === 'failed') return "Unknown: the cost ledger couldn't be read.";
  if (cost.kind === 'none')
    return 'Unknown: no priced AI call was booked for this workflow in the last 30 days.';
  const amount = formatMicros(e.aiCostMicros.toString());
  const unpriced = e.aiCostUnpriced ? ' Some AI steps have no price, so they add nothing.' : '';
  const basis = "each call at this workflow's average booked call over the last 30 days";
  return e.loops
    ? `About ${amount} a pass, ${basis}; a loop repeats it.${unpriced}`
    : `About ${amount} at most, ${basis}.${unpriced}`;
}
