import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { gateAllows, type GateRow } from '../../../src/gate/gate.js';
import { keyFor } from '../../../src/idempotency/key-for.js';
import { planNextStep, type OpenStep } from '../../../src/planner/plan-next-step.js';
import { baseDelayMs, equalJitterMs, retryPolicy } from '../../../src/retry/retry-policy.js';
import {
  canTransitionRun,
  isTerminalRun,
  RUN_STATUSES,
  type RunStatus,
} from '../../../src/state-machine/state-machine.js';
import { renderTemplate, type TemplateScope } from '../../../src/templates/resolve.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { catalog } from '../../support/plan.js';

// Random seed each run so new counterexamples can turn up; fast-check prints the seed to replay one.
const RUNS = { numRuns: 200 };

function parsed(raw: unknown): WorkflowDefinition {
  const result = parseDefinition(raw);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.definition;
}

const segment = fc.stringMatching(/^[a-z][a-z0-9_]{0,7}$/);
const PROTO_KEYS = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'];

describe('template resolver properties', () => {
  it('REQ-062: never reads an inherited key, for random bodies and paths', () => {
    fc.assert(
      fc.property(
        fc.dictionary(segment, fc.string()),
        fc.constantFrom(...PROTO_KEYS),
        (body, inherited) => {
          const scope: TemplateScope = { trigger: { body }, nodes: {} };
          const result = renderTemplate(`{{trigger.body.${inherited}}}`, scope);
          // Only an own key of that name may resolve; fc.dictionary never makes one for these names.
          expect(result.ok).toBe(Object.hasOwn(body, inherited));
        },
      ),
      RUNS,
    );
  });

  it('REQ-011: an own key resolves to its value and a substituted {{...}} is never resolved again', () => {
    fc.assert(
      fc.property(segment, fc.string(), (key, value) => {
        const injected = `{{${value}}}{{trigger.body.${key}}}`;
        const scope: TemplateScope = { trigger: { body: { [key]: injected } }, nodes: {} };
        const result = renderTemplate(`<{{trigger.body.${key}}}>`, scope);
        expect(result).toEqual({ ok: true, value: `<${injected}>` });
      }),
      RUNS,
    );
  });
});

describe('run state machine properties', () => {
  it('REQ-020: any sequence of allowed events stays in the six statuses, and terminal states absorb', () => {
    const status = fc.constantFrom(...RUN_STATUSES);
    fc.assert(
      fc.property(fc.array(status, { maxLength: 40 }), (attempts) => {
        let current: RunStatus = 'queued';
        let terminalAt: RunStatus | undefined;
        for (const next of attempts) {
          if (terminalAt !== undefined) {
            // Nothing leaves a terminal status, not even to itself.
            expect(canTransitionRun(current, next)).toBe(false);
            continue;
          }
          if (!canTransitionRun(current, next)) continue;
          current = next;
          expect(RUN_STATUSES).toContain(current);
          if (isTerminalRun(current)) terminalAt = current;
        }
      }),
      RUNS,
    );
  });
});

describe('publish validation properties', () => {
  // Each node is a valid delay or an unknown type, and its next is null, a real node or a missing one.
  const graph = fc.integer({ min: 1, max: 8 }).chain((size) =>
    fc.array(
      fc.record({
        known: fc.boolean(),
        next: fc.oneof(
          fc.constant<null | { real: number } | { missing: number }>(null),
          fc.integer({ min: 0, max: size - 1 }).map((real) => ({ real })),
          fc.integer({ min: 0, max: 5 }).map((missing) => ({ missing })),
        ),
      }),
      { minLength: size, maxLength: size },
    ),
  );

  it('REQ-003: a random graph reports exactly its dangling references and unknown types', () => {
    fc.assert(
      fc.property(graph, (nodes) => {
        const def = parsed({
          id: 'wf_p',
          name: 'p',
          trigger: { type: 'manual' },
          entry: 'n0',
          limits: { max_steps: 5 },
          nodes: nodes.map((n, i) => ({
            id: `n${String(i)}`,
            type: n.known ? 'delay' : `bogus_${String(i)}`,
            params: n.known ? { seconds: 1 } : {},
            next:
              n.next === null
                ? null
                : 'real' in n.next
                  ? `n${String(n.next.real)}`
                  : `missing_${String(n.next.missing)}`,
          })),
        });
        const expected = nodes.flatMap((n, i) => [
          ...(n.known ? [] : [`invalid_node_type@nodes.${String(i)}.type`]),
          ...(n.next !== null && 'missing' in n.next
            ? [`dangling_reference@nodes.${String(i)}.next`]
            : []),
        ]);
        const result = validateDefinition(def, catalog);
        const got = result.ok ? [] : result.errors.map((e) => `${e.code}@${e.path}`);
        expect(got.sort()).toEqual(expected.sort());
      }),
      RUNS,
    );
  });
});

describe('idempotency key properties', () => {
  // Real ids are fixed-length run_<uuid>, but injectivity must not lean on that: short strings make
  // "a1" + 2 and "a" + 12 meet unless the separator does its job.
  const runId = fc.oneof(
    fc.uuid().map((u) => `run_${u}`),
    fc.string({ unit: fc.constantFrom('a', '1', '2', ':'), maxLength: 4 }),
  );
  const seq = fc.oneof(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 1_000_000 }));

  it('REQ-009: keyFor is injective over (runId, stepSeq)', () => {
    fc.assert(
      fc.property(runId, seq, runId, seq, (r1, s1, r2, s2) => {
        fc.pre(r1 !== r2 || s1 !== s2);
        expect(keyFor(r1, s1)).not.toBe(keyFor(r2, s2));
      }),
      { numRuns: 2000 },
    );
  });

  it('REQ-009: moving digits between the run id and the step_seq always changes the key', () => {
    fc.assert(
      fc.property(
        runId,
        fc.integer({ min: 1, max: 9 }),
        fc.integer({ min: 0, max: 999 }),
        (base, d, n) => {
          // run "x1" at step 23 and run "x" at step 123 must never share a key.
          expect(keyFor(`${base}${String(d)}`, n + 1)).not.toBe(
            keyFor(base, Number(`${String(d)}${String(n + 1)}`)),
          );
        },
      ),
      RUNS,
    );
  });
});

describe('retry backoff properties', () => {
  it('REQ-054: equal jitter stays inside [half the capped delay, the capped delay] for every attempt', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60_000 }),
        fc.integer({ min: 0, max: 120_000 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        (base, extra, attempt, unit) => {
          const policy = retryPolicy({
            httpMaxRetries: 5,
            retryBaseMs: base,
            retryCapMs: base + extra,
          });
          const capped = baseDelayMs(attempt, policy);
          expect(capped).toBeLessThanOrEqual(policy.capMs);
          const delay = equalJitterMs(capped, unit);
          expect(delay).toBeGreaterThanOrEqual(Math.floor(capped / 2));
          expect(delay).toBeLessThanOrEqual(capped);
        },
      ),
      RUNS,
    );
  });
});

describe('planner properties', () => {
  // A self-looping POST: every step is a keyed side effect, so resumes go through the key check.
  const poke = parsed({
    id: 'wf_poke',
    name: 'poke',
    trigger: { type: 'manual' },
    entry: 'poke',
    limits: { max_steps: 25 },
    nodes: [
      {
        id: 'poke',
        type: 'http_request',
        params: { method: 'POST', url: 'http://w/x', body: {} },
        next: 'poke',
      },
    ],
  });
  const scope: TemplateScope = { trigger: { body: {} }, nodes: {} };

  // What happens to each attempt the worker makes: it succeeds, fails and waits to retry, or the worker dies mid-send.
  const outcome = fc.constantFrom('succeed', 'retry', 'crash');

  it('REQ-057: the step count equals the distinct step_seq values, through retries and resumes', () => {
    fc.assert(
      fc.property(
        fc.array(outcome, { maxLength: 80 }),
        fc.integer({ min: 1, max: 40 }),
        (outcomes, ceiling) => {
          let stepsExecuted = 0;
          let open: OpenStep | null = null;
          const seqs: number[] = [];
          for (const o of outcomes) {
            const plan = planNextStep({
              runId: 'run_p',
              definition: poke,
              catalog,
              stepsExecuted,
              currentNodeId: 'poke',
              openStep: open,
              scope,
              latestGate: null,
              lastSensitiveStepSeq: null,
              stepCeiling: ceiling,
            });
            if (plan.kind === 'cap_exceeded') {
              expect(stepsExecuted).toBe(Math.min(25, ceiling));
              break;
            }
            if (plan.kind !== 'step' && plan.kind !== 'resume') {
              throw new Error(`unexpected ${plan.kind}`);
            }
            const { stepSeq, idempotencyKey } = plan.planned;
            expect(idempotencyKey).toBe(keyFor('run_p', stepSeq));
            if (plan.kind === 'step') {
              // A new row takes the next step_seq and counts once, at allocation (D-023).
              expect(stepSeq).toBe(stepsExecuted + 1);
              stepsExecuted = stepSeq;
              seqs.push(stepSeq);
            } else {
              expect(stepSeq).toBe(open?.stepSeq);
            }
            const attempt: number = (open?.attempt ?? 0) + 1;
            open =
              o === 'succeed'
                ? null
                : {
                    stepSeq,
                    nodeId: 'poke',
                    nodeType: 'http_request',
                    status: o === 'retry' ? 'retry_wait' : 'dispatching',
                    idempotencyKey,
                    attempt,
                  };
          }
          expect(stepsExecuted).toBe(new Set(seqs).size);
          expect(seqs).toEqual(seqs.map((_, i) => i + 1));
        },
      ),
      RUNS,
    );
  });

  it('REQ-017: a sensitive step is allowed only by an approved gate of this run after the last sensitive step', () => {
    const status = fc.constantFrom<GateRow['status']>('pending', 'approved', 'rejected', 'closed');
    fc.assert(
      fc.property(
        fc.option(
          fc.record({
            stepSeq: fc.integer({ min: 0, max: 4 }),
            status,
            runId: fc.constantFrom('run_1', 'run_2'),
          }),
          { nil: null },
        ),
        fc.integer({ min: 1, max: 5 }),
        fc.option(fc.integer({ min: 0, max: 4 }), { nil: null }),
        (row, stepSeq, lastSensitiveStepSeq) => {
          const gate: GateRow | null =
            row === null ? null : { approvalId: 'apr', nodeId: 'g', ...row };
          const allowed = gateAllows(gate, { runId: 'run_1', stepSeq, lastSensitiveStepSeq });
          const expected =
            gate !== null &&
            gate.status === 'approved' &&
            gate.runId === 'run_1' &&
            gate.stepSeq < stepSeq &&
            (lastSensitiveStepSeq === null || gate.stepSeq > lastSensitiveStepSeq);
          expect(allowed).toBe(expected);
        },
      ),
      // Small ranges so the boundaries (equal step_seq values) come up often.
      { numRuns: 2000 },
    );
  });
});
