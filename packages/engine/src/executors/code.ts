import type { ValidateFunction } from 'ajv';
import { keyFor } from '../idempotency/key-for.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { CodeRunner, CodeSeed } from '../ports/code-runner.js';
import { compileOutputSchema, errorFieldPath } from '../schema/json-schema.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';

// Distinct output_schemas a worker keeps compiled; only a memory bound.
const SCHEMA_CACHE_SIZE = 128;
const MAX_REPORTED_ERRORS = 20;

export interface CodeExecutorDeps {
  readonly runner: CodeRunner;
}

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** FNV-1a over the step's key: a stable 32-bit seed with no I/O, so a re-run draws the same. */
export function randomSeedFor(runId: string, stepSeq: number): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(keyFor(runId, stepSeq))) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function codeFailure(message: string, body: Readonly<Record<string, unknown>>): StepResult {
  // Never retried: the same program on the same input fails the same way (REQ-497).
  return { kind: 'failed', class: 'permanent', error: { code: 'code_error', message, body } };
}

/**
 * Runs a `code` step (REQ-497): the resolved `input` goes to the runner, and the value it returns
 * must match `output_schema`. Unlike `ai`, there is no repair call, since code is deterministic.
 */
export function codeExecutor(deps: CodeExecutorDeps): NodeExecutor {
  const compiled = new Map<string, ValidateFunction | null>();

  function validatorFor(schema: Readonly<Record<string, unknown>>): ValidateFunction | null {
    const key = JSON.stringify(schema);
    const hit = compiled.get(key);
    if (hit !== undefined) return hit;
    const result = compileOutputSchema(schema);
    const validate = result.ok ? result.validate : null;
    const oldest = compiled.keys().next();
    if (compiled.size >= SCHEMA_CACHE_SIZE && oldest.done !== true) compiled.delete(oldest.value);
    compiled.set(key, validate);
    return validate;
  }

  return {
    type: 'code',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const { source, language, input, output_schema: schema, clock } = step.input;
      if (
        typeof source !== 'string' ||
        (language !== 'javascript' && language !== 'typescript') ||
        !isJsonObject(input) ||
        !isJsonObject(schema)
      ) {
        // Publish checks all four, so only a snapshot from before that check gets here.
        return codeFailure('The code step is missing source, language, input or output_schema', {
          reason: 'invalid_step',
        });
      }
      let seed: CodeSeed | null = null;
      if (clock === 'seeded') {
        // A wiring gap, but failing the step keeps it from being reclaimed over and over.
        if (ctx.runCreatedAtMs === undefined) {
          return codeFailure('The worker gave a seeded code step no run clock', {
            reason: 'invalid_step',
          });
        }
        seed = { clock: ctx.runCreatedAtMs, random: randomSeedFor(step.runId, step.stepSeq) };
      }
      const plan = ctx.runtimeLimits;
      const limits = {
        ...(plan?.code_step_time_ms == null ? {} : { timeMs: plan.code_step_time_ms }),
        ...(plan?.code_step_memory_bytes == null
          ? {}
          : { memoryBytes: plan.code_step_memory_bytes }),
      };
      const outcome = await deps.runner.run({
        source,
        language,
        input,
        seed,
        ...(Object.keys(limits).length === 0 ? {} : { limits }),
      });
      if (!outcome.ok) {
        return codeFailure(`${outcome.reason}: ${outcome.message}`, {
          reason: outcome.reason,
          stack: outcome.stack,
        });
      }
      const validate = validatorFor(schema);
      if (validate === null) {
        return codeFailure('output_schema does not compile', { reason: 'output_schema' });
      }
      if (!validate(outcome.output)) {
        const errors = (validate.errors ?? [])
          .slice(0, MAX_REPORTED_ERRORS)
          .map((e) => `${errorFieldPath(e).join('.') || '(root)'} ${e.message ?? 'is invalid'}`);
        return codeFailure(`output_schema: ${errors.join('; ')}`, {
          reason: 'output_schema',
          errors,
        });
      }
      return { kind: 'succeeded', output: outcome.output, next: nextOf(step) };
    },
  };
}
