import type { JSX } from 'react';
import type { AiCallAttempt, RedactedDefinition, Step } from '@relay/contract';
import { Tokens } from './ai-attempts.js';
import { JsonDiff, jsonDiff, type DiffRow } from './json-diff.js';
import { JsonView } from './json-view.js';

export type FirstTry =
  | { kind: 'passed' }
  | { kind: 'repaired'; errors: readonly string[] }
  | { kind: 'failed'; errors: readonly string[] }
  | { kind: 'unrepaired'; errors: readonly string[] }
  | { kind: 'unknown' };

export interface Choice {
  field: string;
  value: unknown;
  options: readonly unknown[];
}

export type Way =
  | { kind: 'condition'; stepSeq: number; nodeId: string; result: boolean; went: string }
  | { kind: 'next'; stepSeq: number; nodeId: string }
  | { kind: 'none' };

export interface AiDecision {
  firstTry: FirstTry;
  choices: readonly Choice[];
  way: Way;
  repair: readonly DiffRow[] | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The engine unwraps one ```json fence before parsing (executors/ai.ts); the card reads it the same way.
const FENCED = /^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/;

function parsed(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(FENCED.exec(trimmed)?.[1] ?? trimmed);
  } catch {
    return raw;
  }
}

/** The last attempt's calls: a retried step keeps every attempt's calls in one list. */
function lastPair(calls: readonly AiCallAttempt[]): {
  one: AiCallAttempt | undefined;
  two: AiCallAttempt | undefined;
} {
  const at = calls.findLastIndex((c) => c.call === 1);
  if (at === -1) return { one: undefined, two: undefined };
  const next = calls[at + 1];
  return { one: calls[at], two: next?.call === 2 ? next : undefined };
}

function firstTryOf(one: AiCallAttempt | undefined, two: AiCallAttempt | undefined): FirstTry {
  if (one === undefined) return { kind: 'unknown' };
  if (one.validation_errors.length === 0) return { kind: 'passed' };
  if (two === undefined) return { kind: 'unrepaired', errors: one.validation_errors };
  if (two.validation_errors.length === 0)
    return { kind: 'repaired', errors: one.validation_errors };
  return { kind: 'failed', errors: one.validation_errors };
}

function choicesOf(output: unknown, schema: unknown): Choice[] {
  if (!isRecord(output) || !isRecord(schema) || !isRecord(schema['properties'])) return [];
  const out: Choice[] = [];
  for (const [field, prop] of Object.entries(schema['properties'])) {
    if (!isRecord(prop) || !Array.isArray(prop['enum']) || !Object.hasOwn(output, field)) continue;
    out.push({ field, value: output[field], options: prop['enum'] });
  }
  return out;
}

function conditionResult(step: Step): boolean | null {
  const output: unknown = step.output;
  return isRecord(output) && typeof output['result'] === 'boolean' ? output['result'] : null;
}

function wayOf(step: Step, definition: RedactedDefinition, steps: readonly Step[]): Way {
  const reads = `nodes.${step.node_id}.output`;
  const after = steps
    .filter((s) => s.step_seq > step.step_seq)
    .sort((a, b) => a.step_seq - b.step_seq);
  // A loop's next pass of this node starts a new decision; nothing past it belongs to this one.
  const pass = after.findIndex((s) => s.node_id === step.node_id);
  const mine = pass === -1 ? after : after.slice(0, pass);
  for (const later of mine) {
    if (later.type !== 'condition') continue;
    const node = definition.nodes.find((n) => n.id === later.node_id);
    const result = conditionResult(later);
    if (node === undefined || result === null) continue;
    if (!JSON.stringify(node.params ?? {}).includes(reads)) continue;
    const went = (result ? node.on_true : node.on_false) ?? 'end of run';
    return { kind: 'condition', stepSeq: later.step_seq, nodeId: later.node_id, result, went };
  }
  const next = after[0];
  return next === undefined
    ? { kind: 'none' }
    : { kind: 'next', stepSeq: next.step_seq, nodeId: next.node_id };
}

/** The AI decision card's facts, from the step's stored calls and the run's snapshot (REQ-370). */
export function aiDecision(
  step: Step,
  definition: RedactedDefinition,
  steps: readonly Step[],
): AiDecision {
  const calls = step.attempts.filter((a): a is AiCallAttempt => a.kind === 'ai_call');
  const { one, two } = lastPair(calls);
  const node = definition.nodes.find((n) => n.id === step.node_id);
  return {
    firstTry: firstTryOf(one, two),
    choices: choicesOf(step.output, node?.params?.['output_schema']),
    way: wayOf(step, definition, steps),
    repair:
      one === undefined || two === undefined
        ? null
        : jsonDiff(parsed(one.raw_text), parsed(two.raw_text)),
  };
}

const FIRST_TRY: Record<FirstTry['kind'], string> = {
  passed: 'Matched the schema on the first try.',
  repaired: 'Call 1 didn’t match the schema; the repair call did.',
  failed: 'Neither call matched the schema.',
  unrepaired: 'Call 1 didn’t match the schema, and no repair call is recorded.',
  unknown: 'No model call is recorded for this step.',
};

const shown = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value);

function WayTaken(props: { way: Way }): JSX.Element {
  const { way } = props;
  if (way.kind === 'condition')
    return (
      <p className="m-0">
        Step {way.stepSeq}, {way.nodeId}, read it: result {String(way.result)}, went to {way.went}.
      </p>
    );
  if (way.kind === 'next')
    return (
      <p className="m-0">
        Step {way.stepSeq}, {way.nodeId}, ran next.
      </p>
    );
  return <p className="m-0">Nothing has run after it.</p>;
}

/**
 * One `ai` step's decision in a card (REQ-370): whether the first call matched the schema, the
 * enum values picked, where the run went from there, the repair as a field diff, and the final
 * output. Model text renders as escaped text only (REQ-040).
 */
export function AiDecisionCard(props: {
  step: Step;
  definition: RedactedDefinition;
  steps: readonly Step[];
}): JSX.Element {
  const { step } = props;
  const d = aiDecision(step, props.definition, props.steps);
  const seq = String(step.step_seq);
  const id = `ai-decision-${seq}`;
  return (
    <section
      aria-labelledby={id}
      className="grid gap-2 rounded-control border border-border p-2 text-sm"
    >
      <h3 id={id} className="m-0 text-sm">
        AI decision
      </h3>
      <p className="m-0">{FIRST_TRY[d.firstTry.kind]}</p>
      {'errors' in d.firstTry && (
        <ul aria-label="Call 1 validation errors" className="m-0">
          {d.firstTry.errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
      {d.choices.length > 0 && (
        <table className="w-full break-words">
          <caption className="text-left font-medium">Choices</caption>
          <thead>
            <tr>
              <th scope="col">Field</th>
              <th scope="col">Picked</th>
              <th scope="col">Could pick</th>
            </tr>
          </thead>
          <tbody>
            {d.choices.map((c) => (
              <tr key={c.field}>
                <th scope="row" className="font-mono text-xs">
                  {c.field}
                </th>
                <td className="font-mono text-xs wrap-anywhere">{shown(c.value)}</td>
                <td className="text-xs">{c.options.map(shown).join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <WayTaken way={d.way} />
      {d.repair !== null && (
        <JsonDiff
          rows={d.repair}
          caption="Repair: call 1 against call 2"
          beforeLabel="Call 1"
          afterLabel="Call 2"
        />
      )}
      {step.output !== null && (
        <JsonView value={step.output} label={`Final output of step ${seq}`} />
      )}
      {step.tokens !== null && (
        <p className="m-0">
          Tokens: <Tokens tokens={step.tokens} />
        </p>
      )}
    </section>
  );
}
