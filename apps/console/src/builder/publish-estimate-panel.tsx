import { useId, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { AI_CALLS_PER_STEP, estimatePublish, formatSpan } from './publish-estimate.js';

const NUMBER = new Intl.NumberFormat('en-US');
const count = (n: number, one: string, many: string): string =>
  `${NUMBER.format(n)} ${n === 1 ? one : many}`;

/**
 * The publish dialog's estimate (REQ-373): the most one run of this definition can take, from
 * the definition alone, so it shows before anything is saved. Cost waits for part two.
 */
export function PublishEstimate(props: {
  definition: WorkflowDefinition;
  /** RELAY_ENFORCE_LIMITS: the timeout and AI token caps stop a run, not just get recorded. */
  limitsEnforced: boolean;
}): JSX.Element {
  const { limits } = props.definition;
  const headingId = useId();
  const e = estimatePublish(props.definition);
  const steps = e.loops
    ? `Up to ${String(limits.max_steps)}, the step cap: a loop can repeat until the run stops there.`
    : e.overCap
      ? `The longest path is longer than the step cap of ${String(limits.max_steps)}, so a run that takes it fails at the cap.`
      : `Up to ${String(e.steps)} (the cap is ${String(limits.max_steps)}).`;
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
    count(limits.max_steps, 'step', 'steps') +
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
