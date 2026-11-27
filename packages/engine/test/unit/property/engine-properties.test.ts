import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import type { GateRow } from '../../../src/gate/gate.js';
import { keyFor } from '../../../src/idempotency/key-for.js';
import { planNextStep, type OpenStep } from '../../../src/planner/plan-next-step.js';
import { baseDelayMs, equalJitterMs, retryPolicy } from '../../../src/retry/retry-policy.js';
import {
  canTransitionRun,
  isTerminalRun,
  RUN_STATUSES,
  RUN_TRANSITIONS,
  type RunStatus,
} from '../../../src/state-machine/state-machine.js';
import { renderTemplate, type TemplateScope } from '../../../src/templates/resolve.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { catalog } from '../../support/plan.js';

// Random seed each run so new counterexamples can turn up; fast-check prints the seed to replay one.
const RUNS = { numRuns: 300 };

// Oracles come from the specs (D-012, D-081, the API contract), never from the code under test.
const CONTRACT_TERMINAL: ReadonlySet<RunStatus> = new Set(['succeeded', 'failed', 'cancelled']);

function parsed(raw: unknown): WorkflowDefinition {
  const result = parseDefinition(raw);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.definition;
}

const segment = fc.stringMatching(/^[a-z][a-z0-9_]{0,7}$/);
const PROTO_KEYS = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'] as const;

describe('template resolver properties', () => {
  // A body that sometimes has the probed prototype name as an own key, under either root, maybe nested.
  const lookupCase = fc.record({
    rest: fc.dictionary(segment, fc.string()),
    probe: fc.constantFrom(...PROTO_KEYS),
    own: fc.boolean(),
    value: fc.string(),
    nested: fc.boolean(),
    root: fc.constantFrom('trigger', 'nodes'),
  });

  it('REQ-062: a prototype name resolves only when it is an own key, at any depth, under either root', () => {
    fc.assert(
      fc.property(lookupCase, ({ rest, probe, own, value, nested, root }) => {
        // fromEntries defines own properties, so even `__proto__` becomes a plain own key here.
        const ownEntry: [string, string][] = own ? [[probe, value]] : [];
        const leaf: Record<string, string> = Object.fromEntries([
          ...Object.entries(rest),
          ...ownEntry,
        ]);
        const data = nested ? { inner: leaf } : leaf;
        const at = nested ? `inner.${probe}` : probe;
        const scope: TemplateScope =
          root === 'trigger'
            ? { trigger: { body: data }, nodes: {} }
            : { trigger: { body: {} }, nodes: { n1: { output: data } } };
        const path = root === 'trigger' ? `trigger.body.${at}` : `nodes.n1.output.${at}`;
        const result = renderTemplate(`{{${path}}}`, scope);
        if (own) expect(result).toEqual({ ok: true, value });
        else expect(result.ok).toBe(false);
      }),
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
  it('REQ-020: the contract terminals are exactly the terminal statuses, and they absorb every event', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...RUN_STATUSES),
        fc.constantFrom(...RUN_STATUSES),
        (from, to) => {
          expect(isTerminalRun(from)).toBe(CONTRACT_TERMINAL.has(from));
          if (CONTRACT_TERMINAL.has(from)) expect(canTransitionRun(from, to)).toBe(false);
        },
      ),
      RUNS,
    );
  });

  it('REQ-020: no walk along allowed transitions from queued strands a run where it can never finish', () => {
    // Statuses from which a contract terminal is reachable, worked out from the table itself.
    const canFinish = new Set<RunStatus>(CONTRACT_TERMINAL);
    for (let changed = true; changed;) {
      changed = false;
      for (const t of RUN_TRANSITIONS) {
        if (t.from !== null && !canFinish.has(t.from) && canFinish.has(t.to)) {
          canFinish.add(t.from);
          changed = true;
        }
      }
    }
    fc.assert(
      fc.property(fc.array(fc.nat(), { maxLength: 60, size: 'max' }), (picks) => {
        let current: RunStatus = 'queued';
        for (const pick of picks) {
          const allowed = RUN_STATUSES.filter((s) => canTransitionRun(current, s));
          if (allowed.length === 0) break;
          current = allowed[pick % allowed.length] ?? current;
          expect(canFinish.has(current)).toBe(true);
        }
      }),
      RUNS,
    );
  });
});

type Target = null | { readonly real: number } | { readonly missing: number };

describe('publish validation properties', () => {
  const target = (size: number): fc.Arbitrary<Target> =>
    fc.oneof(
      fc.constant<Target>(null),
      fc.integer({ min: 0, max: size - 1 }).map((real) => ({ real })),
      fc.integer({ min: 0, max: 5 }).map((missing) => ({ missing })),
    );
  // delay (next, maybe missing its required param), condition (on_true and on_false), or an unknown type.
  const graph = fc.integer({ min: 1, max: 8 }).chain((size) =>
    fc.record({
      entryExists: fc.boolean(),
      nodes: fc.array(
        fc.record({
          kind: fc.constantFrom('delay', 'condition', 'bogus'),
          paramMissing: fc.boolean(),
          next: target(size),
          onTrue: target(size),
          onFalse: target(size),
        }),
        { minLength: size, maxLength: size },
      ),
    }),
  );

  const ref = (t: Target): string | null =>
    t === null ? null : 'real' in t ? `n${String(t.real)}` : `missing_${String(t.missing)}`;
  const dangles = (t: Target): boolean => t !== null && 'missing' in t;

  it('REQ-003: a random graph reports exactly its dangling entry and references, unknown types and missing params', () => {
    fc.assert(
      fc.property(graph, ({ entryExists, nodes }) => {
        const def = parsed({
          id: 'wf_p',
          name: 'p',
          trigger: { type: 'manual' },
          entry: entryExists ? 'n0' : 'nowhere',
          limits: { max_steps: 5 },
          nodes: nodes.map((n, i) => {
            const id = `n${String(i)}`;
            if (n.kind === 'condition') {
              return {
                id,
                type: 'condition',
                params: n.paramMissing
                  ? { left: 'a', op: 'equals' }
                  : { left: 'a', op: 'equals', right: 'a' },
                on_true: ref(n.onTrue),
                on_false: ref(n.onFalse),
              };
            }
            return {
              id,
              type: n.kind === 'delay' ? 'delay' : `bogus_${String(i)}`,
              params: n.kind === 'delay' && !n.paramMissing ? { seconds: 1 } : {},
              next: ref(n.next),
            };
          }),
        });
        const expected = [
          ...(entryExists ? [] : ['dangling_entry@entry']),
          ...nodes.flatMap((n, i) => {
            const base = `nodes.${String(i)}`;
            if (n.kind === 'condition') {
              return [
                ...(n.paramMissing ? [`missing_required_param@${base}.params.right`] : []),
                ...(dangles(n.onTrue) ? [`dangling_reference@${base}.on_true`] : []),
                ...(dangles(n.onFalse) ? [`dangling_reference@${base}.on_false`] : []),
              ];
            }
            return [
              ...(n.kind === 'bogus' ? [`invalid_node_type@${base}.type`] : []),
              ...(n.kind === 'delay' && n.paramMissing
                ? [`missing_required_param@${base}.params.seconds`]
                : []),
              ...(dangles(n.next) ? [`dangling_reference@${base}.next`] : []),
            ];
          }),
        ];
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

  it('REQ-009: keyFor is injective over (runId, stepSeq), across runs and within one run', () => {
    // Half the pairs share a run, so distinct step_seq values in one run are well sampled.
    const pair = fc.oneof(
      fc.tuple(runId, seq, runId, seq),
      fc.tuple(runId, seq, seq).map(([r, a, b]): [string, number, string, number] => [r, a, r, b]),
    );
    fc.assert(
      fc.property(pair, ([r1, s1, r2, s2]) => {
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
  it('REQ-054: the delay is min(cap, base * 2^(attempt-1)) plus equal jitter over its upper half (D-012)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60_000 }),
        fc.integer({ min: 0, max: 120_000 }),
        fc.oneof(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 1, max: 1000 })),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        (base, extra, attempt, unit) => {
          const cap = base + extra;
          const policy = retryPolicy({ httpMaxRetries: 5, retryBaseMs: base, retryCapMs: cap });
          const capped = baseDelayMs(attempt, policy);
          expect(capped).toBe(Math.min(cap, base * 2 ** (attempt - 1)));
          // Equal jitter: half fixed, half spread by the worker's random unit, rounded down.
          expect(equalJitterMs(capped, unit)).toBe(Math.floor(capped / 2 + (unit * capped) / 2));
        },
      ),
      RUNS,
    );
  });
});

describe('planner properties', () => {
  function pokeLoop(maxSteps: number): WorkflowDefinition {
    // A self-looping POST: every step is a keyed side effect, so resumes go through the key check.
    return parsed({
      id: 'wf_poke',
      name: 'poke',
      trigger: { type: 'manual' },
      entry: 'poke',
      limits: { max_steps: maxSteps },
      nodes: [
        {
          id: 'poke',
          type: 'http_request',
          params: { method: 'POST', url: 'http://w/x', body: {} },
          next: 'poke',
        },
      ],
    });
  }
  const scope: TemplateScope = { trigger: { body: {} }, nodes: {} };

  // What happens to each attempt the worker makes: it succeeds, fails and waits to retry, or the worker dies mid-send.
  const outcome = fc.constantFrom('succeed', 'retry', 'crash');

  it('REQ-019, REQ-057: one count per step_seq through retries and resumes; an open row always resumes; the cap only stops new steps', () => {
    fc.assert(
      fc.property(
        fc.array(outcome, { maxLength: 60, size: 'max' }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 12 }),
        (outcomes, maxSteps, ceiling) => {
          const definition = pokeLoop(maxSteps);
          const cap = Math.min(maxSteps, ceiling);
          let stepsExecuted = 0;
          let open: OpenStep | null = null;
          const seqs: number[] = [];
          for (const o of outcomes) {
            const plan = planNextStep({
              runId: 'run_p',
              definition,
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
              // Only a new step is refused, and only once the effective cap is used up.
              expect(open).toBeNull();
              expect(stepsExecuted).toBe(cap);
              break;
            }
            if (plan.kind !== 'step' && plan.kind !== 'resume') {
              throw new Error(`unexpected ${plan.kind}`);
            }
            if (open !== null) {
              // An open row is always picked up with its own step_seq and key, never re-allocated.
              expect(plan.kind).toBe('resume');
              expect(plan.planned.stepSeq).toBe(open.stepSeq);
            } else {
              expect(plan.kind).toBe('step');
              expect(stepsExecuted).toBeLessThan(cap);
            }
            const { stepSeq, idempotencyKey } = plan.planned;
            expect(idempotencyKey).toBe(keyFor('run_p', stepSeq));
            if (plan.kind === 'step') {
              // The worker counts at allocation (D-023), once, whatever the planner hands back.
              stepsExecuted += 1;
              expect(stepSeq).toBe(stepsExecuted);
              seqs.push(stepSeq);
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
          expect(stepsExecuted).toBeLessThanOrEqual(cap);
        },
      ),
      RUNS,
    );
  });

  it('REQ-017: the planner dispatches a sensitive step only with an approved gate of this run after the last sensitive step (D-081)', () => {
    const refundOnly = parsed({
      id: 'wf_refund',
      name: 'refund',
      trigger: { type: 'manual' },
      entry: 'act',
      limits: { max_steps: 50 },
      nodes: [
        {
          id: 'act',
          type: 'order_action',
          params: { action: 'refund', order_id: 'ord_1' },
          next: null,
        },
      ],
    });
    const status = fc.constantFrom<GateRow['status']>('pending', 'approved', 'rejected', 'closed');
    fc.assert(
      fc.property(
        // Small ranges so equal step_seq values, the boundaries of the rule, come up often.
        fc.option(
          fc.record({
            stepSeq: fc.integer({ min: 0, max: 5 }),
            status,
            runId: fc.constantFrom('run_1', 'run_2'),
          }),
          { nil: null },
        ),
        fc.integer({ min: 0, max: 5 }),
        fc.option(fc.integer({ min: 0, max: 5 }), { nil: null }),
        (row, stepsExecuted, lastSensitiveStepSeq) => {
          const gate: GateRow | null =
            row === null ? null : { approvalId: 'apr', nodeId: 'g', ...row };
          const outcome = planNextStep({
            runId: 'run_1',
            definition: refundOnly,
            catalog,
            stepsExecuted,
            currentNodeId: 'act',
            openStep: null,
            scope: { trigger: { body: {} }, nodes: {} },
            latestGate: gate,
            lastSensitiveStepSeq,
            stepCeiling: 1000,
          });
          if (outcome.kind !== 'step') throw new Error(`unexpected ${outcome.kind}`);
          // The step about to run is S = steps_executed + 1 (D-023); the rule is D-081's wording.
          const s = stepsExecuted + 1;
          const allowed =
            gate !== null &&
            gate.status === 'approved' &&
            gate.runId === 'run_1' &&
            gate.stepSeq < s &&
            (lastSensitiveStepSeq === null || gate.stepSeq > lastSensitiveStepSeq);
          expect(outcome.planned.isSideEffect).toBe(allowed);
          const result = outcome.planned.result;
          expect(result?.kind === 'failed' ? result.error.code : undefined).toBe(
            allowed ? undefined : 'approval_required',
          );
          // A refusal still takes step S, so it counts toward steps_executed, and it never carries a key.
          expect(outcome.planned.stepSeq).toBe(s);
          expect(outcome.planned.idempotencyKey).toBe(allowed ? `run_1:${String(s)}` : null);
        },
      ),
      { numRuns: 2000 },
    );
  });
});
