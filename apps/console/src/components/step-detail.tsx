import type { JSX } from 'react';
import type { AiCallAttempt, HttpCallAttempt, RedactedDefinition, Step } from '@relay/contract';
import { AiAttempts, Tokens } from './ai-attempts.js';
import { hrefFor } from '../app/router.js';
import { JsonView } from './json-view.js';
import { Time } from './time.js';

function conditionResult(step: Step): boolean | null {
  const output: unknown = step.output;
  if (typeof output !== 'object' || output === null || !('result' in output)) return null;
  return typeof output.result === 'boolean' ? output.result : null;
}

/** Where a finished condition went, read from the run's own snapshot (SAD 5.2). */
export function ConditionOutcome(props: {
  step: Step;
  definition: RedactedDefinition;
}): JSX.Element | null {
  const result = conditionResult(props.step);
  if (result === null) return null;
  const node = props.definition.nodes.find((n) => n.id === props.step.node_id);
  if (node === undefined)
    return <p>Result {String(result)}; its node isn't in the run's snapshot.</p>;
  const target = (result ? node.on_true : node.on_false) ?? 'end of run';
  return (
    <p>
      Result <strong>{String(result)}</strong>, went to <code>{target}</code>.
    </p>
  );
}

export function HttpAttempts(props: { attempts: readonly HttpCallAttempt[] }): JSX.Element {
  return (
    <table>
      <caption>Send attempts</caption>
      <thead>
        <tr>
          <th scope="col">Attempt</th>
          <th scope="col">HTTP status</th>
          <th scope="col">Error code</th>
          <th scope="col">Replayed</th>
        </tr>
      </thead>
      <tbody>
        {props.attempts.map((a, i) => (
          <tr key={i}>
            <th scope="row">{i + 1}</th>
            <td>{a.status ?? 'no response'}</td>
            <td>{a.error_code ?? 'none'}</td>
            <td>{a.replayed ? 'yes' : 'no'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function StepDetail(props: { step: Step; definition: RedactedDefinition }): JSX.Element {
  const { step } = props;
  const http = step.attempts.filter((a): a is HttpCallAttempt => a.kind === 'http_call');
  const ai = step.attempts.filter((a): a is AiCallAttempt => a.kind === 'ai_call');
  return (
    <section aria-labelledby="step-title">
      <h2 id="step-title">
        Step {step.step_seq}: {step.node_id} ({step.type})
      </h2>
      <dl>
        <dt>Status</dt>
        <dd>{step.status}</dd>
        <dt>Attempt</dt>
        <dd>{step.attempt}</dd>
        <dt>Started</dt>
        <dd>
          <Time value={step.started_at} />
        </dd>
        <dt>Finished</dt>
        <dd>
          <Time value={step.finished_at} />
        </dd>
        {step.tokens !== null && (
          <>
            <dt>AI tokens</dt>
            <dd>
              <Tokens tokens={step.tokens} />
            </dd>
          </>
        )}
        {step.idempotency_key !== null && (
          <>
            <dt>Idempotency key</dt>
            <dd>
              <code>{step.idempotency_key}</code>
            </dd>
          </>
        )}
        {step.status === 'retry_wait' && (
          <>
            <dt>Next attempt at</dt>
            <dd>
              <Time value={step.next_attempt_at} empty="unknown" />
            </dd>
          </>
        )}
        {step.status === 'waiting' && step.resume_at !== null && (
          <>
            <dt>Resumes at</dt>
            <dd>
              <Time value={step.resume_at} />
            </dd>
          </>
        )}
        {step.approval_id !== null && (
          <>
            <dt>Approval</dt>
            <dd>
              {step.status === 'waiting' ? (
                <a href={hrefFor({ name: 'approvals' })}>Pending approval {step.approval_id}</a>
              ) : (
                <code>{step.approval_id}</code>
              )}
            </dd>
          </>
        )}
      </dl>
      {step.type === 'condition' && <ConditionOutcome step={step} definition={props.definition} />}
      {http.length > 0 && <HttpAttempts attempts={http} />}
      {ai.length > 0 && <AiAttempts attempts={ai} stepSeq={step.step_seq} />}
      <h3>Resolved input</h3>
      <JsonView value={step.input} label={`Input of step ${String(step.step_seq)}`} />
      <h3>Output</h3>
      <JsonView
        value={step.output ?? undefined}
        label={`Output of step ${String(step.step_seq)}`}
      />
      {step.error !== null && (
        <>
          <h3>Error</h3>
          <JsonView value={step.error} label={`Error of step ${String(step.step_seq)}`} />
        </>
      )}
    </section>
  );
}
