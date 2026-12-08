import type { FailureStep } from '@relay/db';

/**
 * A step output past this many bytes of JSON goes to the handler as omitted (REQ-583). The run
 * repository's FAILURE_OUTPUT_MAX_BYTES is the same cap, applied before an output is read.
 */
export const UNDO_OUTPUT_MAX_BYTES = 32 * 1024;
/** All outputs together; past it, later nodes (in id order) go as omitted. */
export const UNDO_OUTPUTS_MAX_BYTES = 256 * 1024;
/** The failed run's input past this many bytes of JSON goes as `{}` with `input_omitted`. */
export const UNDO_INPUT_MAX_BYTES = 64 * 1024;

export interface UndoStep {
  readonly step_seq: number;
  readonly output?: unknown;
  readonly output_omitted?: true;
}

export interface UndoContext {
  readonly input: Readonly<Record<string, unknown>>;
  readonly input_omitted?: true;
  readonly succeeded_nodes: readonly string[];
  readonly steps: Readonly<Record<string, UndoStep>>;
}

// JSON.stringify(undefined) is undefined at run time, whatever its declared type says.
const bytes = (value: unknown): number =>
  Buffer.byteLength(value === undefined ? 'null' : JSON.stringify(value));

/**
 * What a failure handler needs to undo the failed run's work (REQ-583): its input, which nodes
 * succeeded, and their latest outputs. `succeeded_nodes` is always whole, so an undo's check never
 * reads a missing path; an output too big to carry is marked omitted instead, and an undo that
 * reads it fails and lands in the dead-letter view, where a person sees it.
 */
export function undoContext(
  input: Readonly<Record<string, unknown>> | null,
  succeeded: readonly FailureStep[],
): UndoContext {
  // Entries, not assignment: a node id such as `__proto__` must stay an ordinary key.
  const steps: [string, UndoStep][] = [];
  let total = 0;
  for (const s of succeeded) {
    const size = bytes(s.output);
    if (
      s.outputOmitted === true ||
      size > UNDO_OUTPUT_MAX_BYTES ||
      total + size > UNDO_OUTPUTS_MAX_BYTES
    ) {
      steps.push([s.nodeId, { step_seq: s.stepSeq, output_omitted: true }]);
      continue;
    }
    total += size;
    steps.push([s.nodeId, { step_seq: s.stepSeq, output: s.output }]);
  }
  const inputFits = input !== null && bytes(input) <= UNDO_INPUT_MAX_BYTES;
  return {
    input: inputFits ? input : {},
    ...(inputFits ? {} : { input_omitted: true as const }),
    succeeded_nodes: succeeded.map((s) => s.nodeId),
    steps: Object.fromEntries(steps),
  };
}
