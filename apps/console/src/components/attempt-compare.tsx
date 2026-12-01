import { useState, type JSX } from 'react';
import type { Attempt } from '@relay/contract';
import { JsonDiff, jsonDiff } from './json-diff.js';

/**
 * What an attempt shows in a comparison: a send's status, error and replay; a model call's model,
 * finish, tokens, validation errors and its output, parsed when the text is JSON. Messages are
 * left out: they are the same prompt, and long.
 */
export function attemptView(attempt: Attempt): Record<string, unknown> {
  if (attempt.kind === 'http_call') {
    return {
      status: attempt.status,
      error_code: attempt.error_code ?? null,
      replayed: attempt.replayed,
    };
  }
  let output: unknown = attempt.raw_text;
  try {
    output = JSON.parse(attempt.raw_text);
  } catch {
    // Not JSON: compared as text.
  }
  return {
    model: attempt.model_returned,
    finish_reason: attempt.finish_reason,
    tokens: attempt.tokens,
    validation_errors: attempt.validation_errors,
    output,
  };
}

const SELECT = 'font-sans text-sm';

/** Any two attempts of a step side by side as a JSON diff (REQ-245); the last two to start. */
export function AttemptCompare(props: {
  attempts: readonly Attempt[];
  stepSeq: number;
}): JSX.Element | null {
  const n = props.attempts.length;
  // Until the reader picks, the pair follows the last two, so a retry that lands while the step
  // is open shows up here.
  const [picked, setPicked] = useState<{ left: number; right: number } | null>(null);
  if (n < 2) return null;
  const left = Math.min(picked?.left ?? n - 2, n - 1);
  const right = Math.min(picked?.right ?? n - 1, n - 1);
  const a = props.attempts[left];
  const b = props.attempts[right];
  if (a === undefined || b === undefined) return null;
  const options = props.attempts.map((_, i) => (
    <option key={i} value={i}>
      Attempt {i + 1}
    </option>
  ));
  return (
    <section
      aria-label={`Compare attempts of step ${String(props.stepSeq)}`}
      className="grid gap-2"
    >
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="grid gap-1">
          Compare
          <select
            className={SELECT}
            value={left}
            onChange={(e) => {
              setPicked({ left: Number(e.currentTarget.value), right });
            }}
          >
            {options}
          </select>
        </label>
        <label className="grid gap-1">
          With
          <select
            className={SELECT}
            value={right}
            onChange={(e) => {
              setPicked({ left, right: Number(e.currentTarget.value) });
            }}
          >
            {options}
          </select>
        </label>
      </div>
      <JsonDiff
        rows={jsonDiff(attemptView(a), attemptView(b))}
        caption={`Attempt ${String(left + 1)} and attempt ${String(right + 1)}`}
        beforeLabel={`Attempt ${String(left + 1)}`}
        afterLabel={`Attempt ${String(right + 1)}`}
      />
    </section>
  );
}
