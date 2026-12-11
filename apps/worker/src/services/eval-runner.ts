import type {
  ClaimedEvalRun,
  EvalWorkRepository,
  FireOptions,
  ModelPrice,
  NewEvalResult,
  OperatorUsage,
} from '@relay/db';
import {
  aiExecutor,
  renderTemplate,
  routeVersionOf,
  type AiProvider,
  type AiRoute,
  type AttemptRecord,
  type NodeSpec,
  type StepResult,
  type StepType,
  isJsonObject,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import type { AiKeyPolicy } from './ai-key-policy.js';
import { providerCostMicros } from './cost-calls.js';
import type { RunKeyResolver } from './run-key-resolver.js';

export interface EvalRunnerDeps {
  readonly repo: EvalWorkRepository;
  readonly provider: AiProvider;
  readonly ai: {
    /** AI_MODEL: what a run with no model asks for. */
    readonly model: string;
    readonly maxTokens: number;
    readonly timeoutMs: number;
    /** RELAY_AI_NODE_MODELS' allowlist; null allows AI_MODEL only. */
    readonly allowed: ReadonlySet<string> | null;
  };
  /** The catalog's `ai` node, so a case runs through the same executor an ai step does. */
  readonly spec: NodeSpec<StepType>;
  readonly owner: string;
  readonly leaseSeconds: number;
  /** How often the lease is extended while a case is with the model. */
  readonly heartbeatMs: number;
  /** Aborted on shutdown: the case in flight stops and the lease is handed back. */
  readonly shutdown: AbortSignal;
  readonly log: Logger;
  readonly clock?: () => number;
  /** Eval schedules (REQ-500 part two), fired by fireSchedules on their own timer. */
  readonly schedules?: FireOptions;
  /**
   * Opens a workspace's run key for runs that call a route (REQ-500 part three). Absent on a
   * worker that can't call the gateway with one, which then never claims a routed run.
   */
  readonly runKeys?: RunKeyResolver;
  /**
   * Multi mode on a worker with a real key (REQ-754 part two): which key an unrouted run's cases
   * use, as for a run's ai step, and where a case on the operator's key is booked. Absent in
   * single mode, where every run uses the worker's provider as before.
   */
  readonly operatorKey?: {
    readonly policy: AiKeyPolicy;
    book(workspaceId: string, usage: OperatorUsage): Promise<void>;
  };
  /**
   * Multi mode (REQ-780): the claim passes over a suspended org's runs, which wait until the
   * suspension is lifted. Absent in single mode, whose claim is the one before suspension.
   */
  readonly skipSuspendedOrgs?: boolean;
}

export interface EvalRunner {
  /** Claims one due run and works it to the end, or until the lease is lost; 1 if one was claimed. */
  pass(): Promise<number>;
  /**
   * Fires due eval schedules; how many went through (failed fires don't count). Its own loop, so a long run in flight never
   * holds up an occurrence.
   */
  fireSchedules(): Promise<number>;
}

const MILLION = 1_000_000n;
/** How long a routed run waits after its run key couldn't be opened for a transient reason. */
export const EVAL_KEY_RETRY_SECONDS = 30;
/** eval_results.output's cap, as JSON text (migration 0094). */
export const EVAL_OUTPUT_MAX_BYTES = 65_536;

/** A Postgres CHECK violation or data exception: the row as given can never be stored. */
function isPgError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string' &&
    (err.code === '23514' || err.code.startsWith('22'))
  );
}

type Score = Pick<NewEvalResult, 'outcome' | 'output' | 'mismatched' | 'errorCode'>;

/**
 * Exact match on each expected field; the answer's other fields aren't scored. Strict equality,
 * so `"1"` doesn't pass for `1` (REQ-283).
 */
export function scoreCase(
  expected: Readonly<Record<string, string | number | boolean | null>>,
  output: unknown,
): Score {
  const fields = isJsonObject(output) ? output : null;
  const mismatched = Object.keys(expected).filter((key) => {
    const got = fields !== null && Object.hasOwn(fields, key) ? fields[key] : undefined;
    return got !== expected[key];
  });
  return {
    outcome: mismatched.length === 0 ? 'pass' : 'fail',
    output,
    mismatched,
    errorCode: null,
  };
}

/** Why the run's model can't be used, or null when it can. */
export function modelRefusal(
  model: string,
  ai: Pick<EvalRunnerDeps['ai'], 'model' | 'allowed'>,
): string | null {
  if (model === ai.model || ai.allowed?.has(model) === true) return null;
  return `the run asks for model '${model}', which the provider config doesn't allow`;
}

type AiCall = Extract<AttemptRecord, { readonly kind: 'ai_call' }>;

function callsOf(outcome: StepResult | null): AiCall[] {
  const attempts =
    outcome !== null && (outcome.kind === 'succeeded' || outcome.kind === 'failed')
      ? (outcome.attempts ?? [])
      : [];
  return attempts.filter((a): a is AiCall => a.kind === 'ai_call');
}

/** The case's cost from what the provider said, else the price table; null if any call has neither. */
function costOf(
  calls: readonly AiCall[],
  priceOf: (model: string) => ModelPrice | null,
): bigint | null {
  let total = 0n;
  for (const a of calls) {
    const charged = providerCostMicros(a.meta);
    if (charged !== null) {
      total += charged;
      continue;
    }
    const price =
      priceOf(a.modelReturned.length > 0 ? a.modelReturned : a.modelRequested) ??
      priceOf(a.modelRequested);
    if (price === null) return null;
    // Rounded up, as the cost ledger does, so a case never costs less than it used.
    const raw =
      BigInt(a.tokens.prompt) * price.inputPerMillionMicros +
      BigInt(a.tokens.completion) * price.outputPerMillionMicros;
    total += (raw + MILLION - 1n) / MILLION;
  }
  return total;
}

/** The route version a case's calls were answered from, when the gateway named one. */
function answeredVersion(outcome: StepResult | null): number | undefined {
  for (const a of callsOf(outcome)) {
    const version = routeVersionOf(a.meta);
    if (version !== undefined) return version;
  }
  return undefined;
}

/** One case's stored result from the executor's outcome; null outcome means the executor threw. */
function resultOf(
  evalCase: ClaimedEvalRun['cases'][number],
  outcome: StepResult | null,
  priceOf: (model: string) => ModelPrice | null,
): Omit<NewEvalResult, 'caseIndex' | 'caseId' | 'latencyMs'> {
  const calls = callsOf(outcome);
  const score: Score =
    outcome?.kind === 'succeeded'
      ? scoreCase(evalCase.expected, outcome.output)
      : {
          outcome: 'error',
          output: null,
          mismatched: [],
          errorCode:
            outcome === null
              ? 'eval_case_crashed'
              : outcome.kind === 'failed'
                ? outcome.error.code
                : 'eval_step_parked',
        };
  return {
    ...score,
    modelReturned: calls.findLast((a) => a.modelReturned.length > 0)?.modelReturned ?? null,
    promptTokens: calls.reduce((n, a) => n + a.tokens.prompt, 0),
    completionTokens: calls.reduce((n, a) => n + a.tokens.completion, 0),
    costMicros: costOf(calls, priceOf),
  };
}

/**
 * Eval runs on the worker (REQ-283 part two, D-1673). Each case goes through the `ai` executor as
 * a one-step run whose trigger body is the case's input, so a suite scores the prompt exactly as
 * a workflow would send it. Results are stored one by one, fenced on the lease: a worker killed
 * mid-run leaves the cases it finished, and the next claim starts at the first one with no result.
 */
export function createEvalRunner(deps: EvalRunnerDeps): EvalRunner {
  const clock = deps.clock ?? Date.now;

  /**
   * Stores a result; an answer the table can't hold (over 64 KiB, or text jsonb refuses) is
   * stored as an error case instead, so one reply can't fail every reclaim of the run.
   */
  async function recordStorable(id: string, result: NewEvalResult): Promise<boolean> {
    const text = result.output === null ? '' : JSON.stringify(result.output);
    const storable = Buffer.byteLength(text, 'utf8') <= EVAL_OUTPUT_MAX_BYTES;
    const unstorable: NewEvalResult = {
      ...result,
      outcome: 'error',
      output: null,
      mismatched: [],
      errorCode: 'eval_output_unstorable',
    };
    if (!storable) return deps.repo.record(id, deps.owner, unstorable);
    try {
      return await deps.repo.record(id, deps.owner, result);
    } catch (err) {
      // jsonb's spaced text can outgrow the JSON we measured (a CHECK), and jsonb refuses a NUL
      // or a lone surrogate (a class 22 data exception); either way the answer can't be kept.
      if (!isPgError(err)) throw err;
      return deps.repo.record(id, deps.owner, unstorable);
    }
  }

  /**
   * The route a routed run's cases call, with the workspace's run key (REQ-500 part three). A
   * key that is missing or won't open fails the run; with the key service out of reach the run
   * is handed back for a later pass.
   */
  async function routeFor(
    run: ClaimedEvalRun,
    route: string,
  ): Promise<AiRoute | 'ended' | 'handed_back'> {
    const opened = deps.runKeys === undefined ? null : await deps.runKeys.open(run.workspaceId);
    if (opened?.ok === true) {
      return {
        name: route,
        apiKey: opened.apiKey,
        ...(run.routeVersion === null ? {} : { version: run.routeVersion }),
      };
    }
    // The claim leaves routed runs to workers with run keys; this is the belt to that brace.
    const failed = opened?.result ?? {
      kind: 'failed',
      class: 'transient',
      error: {
        code: 'secret_unavailable',
        message: 'this worker cannot open run keys',
      },
    };
    if (failed.class === 'transient') {
      deps.log.warn(
        { eval_run_id: run.id, code: failed.error.code },
        'eval run handed back: run key unavailable',
      );
      // Pushed back rather than released, so an outage doesn't park every newer run behind it.
      await deps.repo.defer(run.id, deps.owner, EVAL_KEY_RETRY_SECONDS);
      return 'handed_back';
    }
    await deps.repo.finish(run.id, deps.owner, {
      state: 'failed',
      code: failed.error.code,
      message: failed.error.message,
    });
    return 'ended';
  }

  /** Works a claimed run; false when it was handed back untouched, so the loop waits. */
  async function work(run: ClaimedEvalRun): Promise<boolean> {
    const model = run.model ?? deps.ai.model;
    let route: AiRoute | undefined;
    let provider = deps.provider;
    let onOperatorKey = false;
    if (run.route === null) {
      const refusal = modelRefusal(model, deps.ai);
      if (refusal !== null) {
        await deps.repo.finish(run.id, deps.owner, {
          state: 'failed',
          code: 'eval_model_not_allowed',
          message: refusal,
        });
        return true;
      }
      // A routed run is on the workspace's own run key and never asks (REQ-754).
      const chosen = await deps.operatorKey?.policy.choose(run.workspaceId);
      // The worker's own provider is exactly no policy (REQ-719 part three).
      const choice = chosen?.kind === 'install' ? undefined : chosen;
      if (choice?.kind === 'refused') {
        await deps.repo.finish(run.id, deps.owner, {
          state: 'failed',
          code: choice.result.error.code,
          message: choice.result.error.message,
        });
        return true;
      }
      if (choice?.kind === 'mock') provider = choice.provider;
      onOperatorKey = choice?.kind === 'operator';
    } else {
      // A routed run's model is the route's to choose, so the allowlist isn't read (D-1643).
      const opened = await routeFor(run, run.route);
      if (opened === 'handed_back') return false;
      if (opened === 'ended') return true;
      route = opened;
    }
    const executor = aiExecutor({
      provider,
      model,
      maxTokens: deps.ai.maxTokens,
      timeoutMs: deps.ai.timeoutMs,
    });
    const prices = new Map<string, ModelPrice | null>();
    const priceOf = (name: string): ModelPrice | null => prices.get(name) ?? null;
    const loadPrices = async (calls: readonly AiCall[]): Promise<void> => {
      for (const a of calls) {
        for (const name of [a.modelReturned, a.modelRequested]) {
          if (name.length > 0 && !prices.has(name)) prices.set(name, await deps.repo.price(name));
        }
      }
    };
    // A case answered on the operator's key is booked, even when the run stops right after: it
    // was spent. A failed booking is logged and the run goes on, so a row the table refuses can't
    // turn into a loop of paid reclaims (D-2236). A mock case is never booked (REQ-754).
    const bookAnswered = async (
      evalCase: ClaimedEvalRun['cases'][number],
      index: number,
      outcome: StepResult | null,
    ): Promise<void> => {
      if (!onOperatorKey || deps.operatorKey === undefined) return;
      if (callsOf(outcome).length === 0) return;
      try {
        await loadPrices(callsOf(outcome));
        const spent = resultOf(evalCase, outcome, priceOf);
        await deps.operatorKey.book(run.workspaceId, {
          origin: 'eval',
          ref: run.id,
          model: spent.modelReturned ?? model,
          modelRequested: model,
          promptTokens: spent.promptTokens,
          completionTokens: spent.completionTokens,
          costMicros: spent.costMicros,
        });
      } catch (err) {
        deps.log.error(
          { err, eval_run_id: run.id, case_index: index },
          "eval case on the operator's key not booked",
        );
      }
    };

    // Lost lease or cancel: the heartbeat aborts the case in flight and nothing more is stored.
    const lost = new AbortController();
    const signal = AbortSignal.any([deps.shutdown, lost.signal]);
    // A function, not the property: the checker would narrow `aborted` across the awaits.
    const stopped = (): boolean => signal.aborted;
    // Kept so the hand-back waits for it: a late extension would undo the release.
    let beat: Promise<void> = Promise.resolve();
    const timer = setInterval(() => {
      beat = deps.repo.heartbeat(run.id, deps.owner, deps.leaseSeconds).then(
        (held) => {
          if (!held) lost.abort();
        },
        (err: unknown) => {
          deps.log.warn({ err, eval_run_id: run.id }, 'eval run heartbeat failed');
        },
      );
    }, deps.heartbeatMs);
    timer.unref();

    try {
      for (const [index, evalCase] of run.cases.entries()) {
        if (run.done.has(index)) continue;
        if (stopped()) break;
        const rendered = renderTemplate(run.prompt, {
          trigger: { body: evalCase.input },
          nodes: {},
        });
        let result: NewEvalResult;
        if (!rendered.ok) {
          result = {
            caseIndex: index,
            caseId: evalCase.id,
            outcome: 'error',
            output: null,
            mismatched: [],
            errorCode: rendered.error.code,
            modelReturned: null,
            promptTokens: 0,
            completionTokens: 0,
            costMicros: 0n,
            latencyMs: null,
          };
        } else {
          const started = clock();
          // Null when the executor threw: a bug, not a model failure.
          let outcome: StepResult | null;
          try {
            outcome = await executor.execute(
              {
                runId: run.id,
                stepSeq: index + 1,
                node: { id: `case_${String(index)}`, type: 'ai' },
                nodeType: 'ai',
                spec: deps.spec,
                input: { prompt: rendered.value, output_schema: run.outputSchema },
                isSideEffect: false,
                idempotencyKey: null,
              },
              { attempt: 1, signal, ...(route === undefined ? {} : { aiRoute: route }) },
            );
          } catch (err) {
            // Aborted mid-call; any other throw is a bug, stored as an error so the run can't
            // turn into a poison loop of reclaims.
            if (stopped()) break;
            deps.log.error({ err, eval_run_id: run.id, case_index: index }, 'eval case crashed');
            outcome = null;
          }
          // An abort ends the call, not the case: the next holder runs it again.
          if (stopped()) {
            await bookAnswered(evalCase, index, outcome);
            break;
          }
          // The first version the gateway answers from is pinned before the case is stored,
          // so every later case, and a reclaim, calls the same one (REQ-500 part three).
          const answered = answeredVersion(outcome);
          if (route !== undefined && route.version === undefined && answered !== undefined) {
            if (!(await deps.repo.pinRoute(run.id, deps.owner, answered))) {
              lost.abort();
              break;
            }
            route = { ...route, version: answered };
          }
          const latencyMs = Math.max(0, Math.round(clock() - started));
          await loadPrices(callsOf(outcome));
          result = {
            caseIndex: index,
            caseId: evalCase.id,
            ...resultOf(evalCase, outcome, priceOf),
            latencyMs,
          };
          // Booked before the result, so a case run again after a crash is booked again: it was
          // spent again.
          await bookAnswered(evalCase, index, outcome);
        }
        if (!(await recordStorable(run.id, result))) {
          lost.abort();
          break;
        }
      }
    } finally {
      clearInterval(timer);
    }

    if (deps.shutdown.aborted) {
      // Handed back so another worker picks it up now, not after the lease runs out.
      await beat;
      await deps.repo.release(run.id, deps.owner);
      return true;
    }
    if (lost.signal.aborted) {
      deps.log.info({ eval_run_id: run.id }, 'eval run lease lost or run cancelled');
      return true;
    }
    await deps.repo.finish(run.id, deps.owner, { state: 'succeeded' });
    return true;
  }

  async function fire(options: FireOptions): Promise<number> {
    try {
      const { fired, failed } = await deps.repo.fireDue(options);
      for (const f of failed) {
        // Rolled back: the schedule stays due and is tried again next pass.
        deps.log.error(
          { err: f.error, workspace_id: f.workspaceId, suite: f.suiteName },
          'eval schedule fire failed',
        );
      }
      for (const f of fired) {
        const fields = {
          workspace_id: f.workspaceId,
          suite: f.suiteName,
          occurrence: f.occurrence.toISOString(),
          outcome: f.outcome,
          eval_run_id: f.runId,
          next_fire_at: f.next?.toISOString() ?? null,
        };
        if (f.outcome === 'queued') deps.log.info(fields, 'eval schedule fired');
        else if (f.outcome === 'bad_cron')
          deps.log.error({ ...fields, err: f.cronError }, 'eval schedule stopped: bad cron');
        else deps.log.warn(fields, 'eval schedule occurrence skipped');
      }
      // Only fires that went through: a pass full of failing schedules waits for the next poll
      // instead of starting again at once.
      return fired.length;
    } catch (err) {
      // A failed fire rolls back and is retried next pass.
      deps.log.error({ err }, 'eval schedules fire failed');
      return 0;
    }
  }

  return {
    async pass() {
      if (deps.shutdown.aborted) return 0;
      const run = await deps.repo.claim(deps.owner, deps.leaseSeconds, {
        routes: deps.runKeys !== undefined,
        ...(deps.skipSuspendedOrgs === true ? { skipSuspendedOrgs: true } : {}),
      });
      if (run === null) return 0;
      deps.log.info(
        {
          eval_run_id: run.id,
          workspace_id: run.workspaceId,
          resumed_cases: run.done.size,
          ...(run.route === null ? {} : { route: run.route, route_version: run.routeVersion }),
        },
        'eval run claimed',
      );
      // A run handed back on an unreachable key service waits for the next poll, not a hot loop.
      return (await work(run)) ? 1 : 0;
    },

    async fireSchedules() {
      if (deps.shutdown.aborted || deps.schedules === undefined) return 0;
      return fire(deps.schedules);
    },
  };
}
