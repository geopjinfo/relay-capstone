import type { JSX } from 'react';
import type { AiCallAttempt, TokenUsage } from '@relay/contract';
import { JsonView, TextView } from './json-view.js';

export function Tokens(props: { tokens: TokenUsage }): JSX.Element {
  const { prompt, completion } = props.tokens;
  return (
    <>
      {prompt} prompt + {completion} completion = {prompt + completion}
    </>
  );
}

// Set by the worker's recorded mode (REQ-551); the api writes it, the console only reads it.
const RECORDED_META = 'x-relay-recorded';

function AiCall(props: { attempt: AiCallAttempt; stepSeq: number }): JSX.Element {
  const { attempt } = props;
  const recorded = attempt.meta?.[RECORDED_META];
  const title = attempt.call === 1 ? 'Call 1' : 'Call 2 (repair)';
  const id = `ai-call-${String(props.stepSeq)}-${String(attempt.call)}`;
  return (
    <section aria-labelledby={id}>
      <h4 id={id}>{title}</h4>
      <dl>
        <dt>Model</dt>
        <dd>
          {attempt.model_requested}
          {attempt.model_returned !== attempt.model_requested && (
            <> (answered by {attempt.model_returned})</>
          )}
        </dd>
        {recorded !== undefined && (
          <>
            <dt>Answer</dt>
            <dd>{recorded} (a replay, no model was called)</dd>
          </>
        )}
        <dt>Prompt version</dt>
        <dd>{attempt.prompt_version}</dd>
        <dt>Finish reason</dt>
        <dd>{attempt.finish_reason}</dd>
        <dt>Tokens</dt>
        <dd>
          <Tokens tokens={attempt.tokens} />
        </dd>
      </dl>
      {attempt.validation_errors.length === 0 ? (
        <p>Output matched the schema.</p>
      ) : (
        <>
          <p>Validation errors:</p>
          <ul aria-label={`Validation errors of ${title.toLowerCase()}`}>
            {attempt.validation_errors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </>
      )}
      <p>Raw model text:</p>
      {/* Model text is untrusted: a <pre> of escaped text, never HTML or markdown (REQ-040). */}
      <TextView value={attempt.raw_text} label={`Raw text of ${title.toLowerCase()}`} />
      <details>
        <summary>Messages sent</summary>
        <JsonView value={attempt.messages} label={`Messages of ${title.toLowerCase()}`} />
      </details>
    </section>
  );
}

/** Every model call of an `ai` step, so a repair or an `ai_output_invalid` shows both (REQ-032). */
export function AiAttempts(props: {
  attempts: readonly AiCallAttempt[];
  stepSeq: number;
}): JSX.Element {
  return (
    <section aria-label="Model calls">
      <h3>Model calls</h3>
      {props.attempts.map((a, i) => (
        <AiCall key={i} attempt={a} stepSeq={props.stepSeq} />
      ))}
    </section>
  );
}
