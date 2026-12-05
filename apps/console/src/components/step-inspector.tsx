import { Tabs } from '@base-ui/react/tabs';
import type { JSX } from 'react';
import type { AiCallAttempt, HttpCallAttempt, RedactedDefinition, Step } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { AiAttempts, Tokens } from './ai-attempts.js';
import { AttemptCompare } from './attempt-compare.js';
import { Duration } from './duration.js';
import { JsonView } from './json-view.js';
import { StatusChip } from './status-chip.js';
import { TechnicalDetails } from './technical-details.js';
import { useView } from '../app/view.js';
import { ConditionOutcome, HttpAttempts } from './step-detail.js';
import { Time } from './time.js';

const TAB =
  'cursor-pointer border-b-2 border-transparent px-2 py-1 text-sm text-fg-muted data-[active]:border-accent data-[active]:text-fg';
const TERM = 'text-fg-muted';
const VALUE = 'm-0 min-w-0 break-words';

function Overview(props: { step: Step; definition: RedactedDefinition }): JSX.Element {
  const { step } = props;
  const simple = useView() === 'simple';
  return (
    <div className="grid gap-3">
      <dl className="m-0 grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className={TERM}>Status</dt>
        <dd className={VALUE}>
          <StatusChip status={step.status} labelled />
        </dd>
        <dt className={TERM}>Started</dt>
        <dd className={VALUE}>
          <Time value={step.started_at} />
        </dd>
        <dt className={TERM}>Finished</dt>
        <dd className={VALUE}>
          <Time value={step.finished_at} />
        </dd>
        <dt className={TERM}>Duration</dt>
        <dd className={VALUE}>
          <Duration ms={step.duration_ms} />
        </dd>
        {step.status === 'retry_wait' && (
          <>
            <dt className={TERM}>Next attempt at</dt>
            <dd className={VALUE}>
              <Time value={step.next_attempt_at} empty="unknown" />
            </dd>
          </>
        )}
        {step.resume_at !== null && (
          <>
            <dt className={TERM}>Resumes at</dt>
            <dd className={VALUE}>
              <Time value={step.resume_at} />
            </dd>
          </>
        )}
        {step.approval_id !== null && (step.status === 'waiting' || !simple) && (
          <>
            <dt className={TERM}>Approval</dt>
            <dd className={VALUE}>
              {step.status === 'waiting' ? (
                <a
                  href={`${hrefFor({ name: 'approvals' })}?${new URLSearchParams({ approval: step.approval_id }).toString()}`}
                >
                  {simple ? 'Pending approval' : `Pending approval ${step.approval_id}`}
                </a>
              ) : (
                <span className="font-mono text-xs">{step.approval_id}</span>
              )}
            </dd>
          </>
        )}
      </dl>
      <TechnicalDetails about={`step ${String(step.step_seq)}`}>
        <dl className="m-0 grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          <dt className={TERM}>Attempt</dt>
          <dd className={VALUE}>{step.attempt}</dd>
          {step.idempotency_key !== null && (
            <>
              <dt className={TERM}>Idempotency key</dt>
              <dd className={`${VALUE} font-mono text-xs`}>{step.idempotency_key}</dd>
            </>
          )}
          {simple && step.approval_id !== null && (
            <>
              <dt className={TERM}>Approval id</dt>
              <dd className={`${VALUE} font-mono text-xs`}>{step.approval_id}</dd>
            </>
          )}
          {simple && step.error !== null && (
            <>
              <dt className={TERM}>Error code</dt>
              <dd className={`${VALUE} font-mono text-xs`}>{step.error.code}</dd>
            </>
          )}
        </dl>
      </TechnicalDetails>
      {step.type === 'condition' && <ConditionOutcome step={step} definition={props.definition} />}
      {step.error !== null && (
        <div
          role="note"
          aria-label="Step error"
          className="rounded-control border border-danger-solid bg-danger-subtle p-2 text-sm"
        >
          {!simple && (
            <>
              <span className="font-mono">{step.error.code}</span>:{' '}
            </>
          )}
          {step.error.message}
          {step.error.status !== undefined && <> (upstream HTTP {step.error.status})</>}
        </div>
      )}
    </div>
  );
}

function InputOutput(props: { step: Step }): JSX.Element {
  const { step } = props;
  const seq = String(step.step_seq);
  return (
    <TechnicalDetails about="input and output">
      <InputOutputJson step={step} seq={seq} />
    </TechnicalDetails>
  );
}

function InputOutputJson(props: { step: Step; seq: string }): JSX.Element {
  const { step, seq } = props;
  return (
    <div className="grid gap-2">
      <h3 className="m-0 text-sm">Resolved input</h3>
      <JsonView value={step.input} label={`Input of step ${seq}`} />
      <h3 className="m-0 text-sm">Output</h3>
      <JsonView value={step.output ?? undefined} label={`Output of step ${seq}`} />
      {step.error !== null && (
        <>
          <h3 className="m-0 text-sm">Error</h3>
          <JsonView value={step.error} label={`Error of step ${seq}`} />
        </>
      )}
    </div>
  );
}

/**
 * One step in tabs (REQ-245): Overview (timing, keys, the gate or condition, the error), Input
 * and output, Attempts (each send, and any two attempts compared as a JSON diff), and AI for
 * a model step's calls and tokens. Tabs that would be empty aren't shown. Keyed by the step, so a new step opens on
 * Overview.
 */
export function StepInspector(props: { step: Step; definition: RedactedDefinition }): JSX.Element {
  const { step } = props;
  const http = step.attempts.filter((a): a is HttpCallAttempt => a.kind === 'http_call');
  const ai = step.attempts.filter((a): a is AiCallAttempt => a.kind === 'ai_call');
  const hasAi = ai.length > 0 || step.tokens !== null;
  const simple = useView() === 'simple';
  return (
    <section
      aria-labelledby="step-title"
      className="grid content-start gap-2 rounded-control border border-border bg-surface p-3"
    >
      <h2 id="step-title" className="m-0 text-base" tabIndex={-1}>
        Step {step.step_seq}: {step.node_id}
        {!simple && ` (${step.type})`}
      </h2>
      <Tabs.Root defaultValue="overview" className="grid gap-3">
        <Tabs.List
          aria-label={`Step ${String(step.step_seq)} details`}
          className="flex flex-wrap gap-1 border-b border-border"
        >
          <Tabs.Tab value="overview" className={TAB}>
            Overview
          </Tabs.Tab>
          <Tabs.Tab value="io" className={TAB}>
            Input and output
          </Tabs.Tab>
          {step.attempts.length > 0 && (
            <Tabs.Tab value="attempts" className={TAB}>
              Attempts
            </Tabs.Tab>
          )}
          {hasAi && (
            <Tabs.Tab value="ai" className={TAB}>
              AI
            </Tabs.Tab>
          )}
        </Tabs.List>
        <Tabs.Panel value="overview">
          <Overview step={step} definition={props.definition} />
        </Tabs.Panel>
        <Tabs.Panel value="io">
          <InputOutput step={step} />
        </Tabs.Panel>
        {step.attempts.length > 0 && (
          <Tabs.Panel value="attempts" className="grid gap-3">
            {simple && (
              <p className="m-0 text-sm">
                {step.attempts.length} attempt{step.attempts.length === 1 ? '' : 's'}.
              </p>
            )}
            <TechnicalDetails about="attempts">
              {http.length > 0 && <HttpAttempts attempts={http} />}
              {ai.length > 0 && http.length === 0 && (
                <p className="m-0 text-sm">
                  {ai.length} model call{ai.length === 1 ? '' : 's'}; the AI tab shows each in full.
                </p>
              )}
              <AttemptCompare attempts={step.attempts} stepSeq={step.step_seq} />
            </TechnicalDetails>
          </Tabs.Panel>
        )}
        {hasAi && (
          <Tabs.Panel value="ai" className="grid gap-2">
            {step.tokens !== null && (
              <p className="m-0 text-sm">
                Tokens: <Tokens tokens={step.tokens} />
              </p>
            )}
            {ai.length > 0 && (
              <TechnicalDetails about="model calls">
                <AiAttempts attempts={ai} stepSeq={step.step_seq} />
              </TechnicalDetails>
            )}
          </Tabs.Panel>
        )}
      </Tabs.Root>
    </section>
  );
}
