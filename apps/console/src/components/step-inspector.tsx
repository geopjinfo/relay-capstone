import { Tabs } from '@base-ui/react/tabs';
import { useState, type JSX, type ReactNode } from 'react';
import type { AiCallAttempt, HttpCallAttempt, RedactedDefinition, Step } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { AiAttempts, Tokens } from './ai-attempts.js';
import { AiDecisionCard } from './ai-decision.js';
import { AttemptCompare } from './attempt-compare.js';
import { Duration } from './duration.js';
import { FieldsView } from './fields-view.js';
import { JsonView } from './json-view.js';
import { StatusChip } from './status-chip.js';
import { TechnicalDetails } from './technical-details.js';
import { useView } from '../app/view.js';
import { ConditionOutcome, HttpAttempts } from './step-detail.js';
import { Time } from './time.js';
import { hasRetryStory, RetryCard } from './retry-card.js';

const TAB =
  'cursor-pointer border-b-2 border-transparent bg-transparent px-2 py-1 text-sm text-fg-muted data-[active]:border-accent data-[active]:text-fg';
const TERM = 'text-fg-muted';
const VALUE = 'm-0 min-w-0 break-words';

function Overview(props: {
  step: Step;
  definition: RedactedDefinition;
  runId?: string;
}): JSX.Element {
  const { step } = props;
  const simple = useView() === 'simple';
  return (
    <div className="grid gap-3">
      <dl className="m-0 grid gap-x-3 gap-y-1 text-sm min-[360px]:grid-cols-[9rem_minmax(0,1fr)]">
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
      {props.runId !== undefined && hasRetryStory(step) && (
        <RetryCard runId={props.runId} step={step} />
      )}
    </div>
  );
}

/** The schema behind a step's output, for its field titles: an ai step's own `output_schema`. */
function outputSchemaOf(step: Step, definition: RedactedDefinition): unknown {
  if (step.type !== 'ai') return undefined;
  const node = definition.nodes.find((n) => n.id === step.node_id);
  return node?.params?.['output_schema'];
}

function InputOutput(props: { step: Step; definition: RedactedDefinition }): JSX.Element {
  const { step } = props;
  const seq = String(step.step_seq);
  return (
    <div className="grid gap-2">
      <h3 className="m-0 text-sm">Resolved input</h3>
      <FieldsView value={step.input} label={`Input of step ${seq}`} />
      <h3 className="m-0 text-sm">Output</h3>
      <FieldsView
        value={step.output ?? undefined}
        schema={outputSchemaOf(step, props.definition)}
        label={`Output of step ${seq}`}
      />
    </div>
  );
}

function InputOutputJson(props: { step: Step }): JSX.Element {
  const { step } = props;
  const seq = String(step.step_seq);
  return (
    <div className="grid gap-2">
      <h3 className="m-0 text-sm">Resolved input</h3>
      <JsonView value={step.input} label={`Input of step ${seq} as JSON`} />
      <h3 className="m-0 text-sm">Output</h3>
      <JsonView value={step.output ?? undefined} label={`Output of step ${seq} as JSON`} />
      {step.error !== null && (
        <>
          <h3 className="m-0 text-sm">Error</h3>
          <JsonView value={step.error} label={`Error of step ${seq} as JSON`} />
        </>
      )}
    </div>
  );
}

/**
 * The workspace route an `ai` step called (REQ-416), read from the run's own snapshot. Simple view
 * names this rather than models (REQ-426); own keys only, as the builder reads it.
 */
function routeOfStep(definition: RedactedDefinition, nodeId: string): string | null {
  const routes = definition.ai_routes;
  if (routes === undefined || !Object.hasOwn(routes, nodeId)) return null;
  return routes[nodeId] ?? null;
}

/**
 * One step in tabs (REQ-245): Overview (timing, keys, the gate or condition, the error), Input
 * and output as fields (REQ-360), Attempts (each send, and any two attempts compared as a JSON
 * diff), AI for a model step's calls and tokens, and the raw JSON in the Developer view. Tabs
 * that would be empty aren't shown. An `ai` step's AI tab opens with its decision card
 * (REQ-370). Keyed by the step, so a new step opens on Overview.
 */
export function StepInspector(props: {
  step: Step;
  definition: RedactedDefinition;
  /** The run's steps, for where an AI decision led (REQ-370); just this one when left out. */
  steps?: readonly Step[];
  /** The step's run, for its Retries card (REQ-386); left out where the api has no such route. */
  runId?: string;
  /** At the header bar's far end, such as the run page's close link. */
  actions?: ReactNode;
}): JSX.Element {
  const { step } = props;
  const http = step.attempts.filter((a): a is HttpCallAttempt => a.kind === 'http_call');
  const ai = step.attempts.filter((a): a is AiCallAttempt => a.kind === 'ai_call');
  const hasAi = ai.length > 0 || step.tokens !== null;
  const simple = useView() === 'simple';
  const route = routeOfStep(props.definition, step.node_id);
  const [tab, setTab] = useState('overview');
  // The JSON tab is Developer only (REQ-360); a switch to Simple while it is open lands on the fields.
  const shown = simple && tab === 'json' ? 'io' : tab;
  return (
    // Framed as a panel (D-2352): the title bar, then the tabs flush under it.
    <section
      aria-labelledby="step-title"
      className="grid min-w-0 content-start rounded-control border border-border bg-surface"
    >
      <div className="flex min-h-12 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border px-4 py-2.5">
        <h2 id="step-title" className="m-0 min-w-0 flex-1 text-sm font-semibold" tabIndex={-1}>
          Step {step.step_seq}: {step.node_id}
          {!simple && ` (${step.type})`}
        </h2>
        {props.actions}
      </div>
      <Tabs.Root
        value={shown}
        onValueChange={(next) => {
          if (typeof next === 'string') setTab(next);
        }}
        className="grid gap-3 px-4 pt-2 pb-4"
      >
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
          {!simple && (
            <Tabs.Tab value="json" className={TAB}>
              JSON
            </Tabs.Tab>
          )}
        </Tabs.List>
        <Tabs.Panel value="overview">
          <Overview
            step={step}
            definition={props.definition}
            {...(props.runId === undefined ? {} : { runId: props.runId })}
          />
        </Tabs.Panel>
        <Tabs.Panel value="io">
          <InputOutput step={step} definition={props.definition} />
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
            {route !== null && (
              <p className="m-0 text-sm">
                Route: <span className="font-mono">{route}</span>
                {simple && ai.length > 0 && (
                  <span className="text-fg-muted">
                    . The models it tried are under Technical details.
                  </span>
                )}
              </p>
            )}
            {step.type === 'ai' ? (
              <AiDecisionCard
                step={step}
                definition={props.definition}
                steps={props.steps ?? [step]}
              />
            ) : (
              step.tokens !== null && (
                <p className="m-0 text-sm">
                  Tokens: <Tokens tokens={step.tokens} />
                </p>
              )
            )}
            {ai.length > 0 && (
              <TechnicalDetails about="model calls">
                <AiAttempts attempts={ai} stepSeq={step.step_seq} />
              </TechnicalDetails>
            )}
          </Tabs.Panel>
        )}
        {!simple && (
          <Tabs.Panel value="json">
            <InputOutputJson step={step} />
          </Tabs.Panel>
        )}
      </Tabs.Root>
    </section>
  );
}
