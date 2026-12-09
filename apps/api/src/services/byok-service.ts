import {
  WorkflowDefinition,
  type DemoChatResponse,
  type DemoCompileResponse,
} from '@relay/contract';
import { UpstreamError, type AiProvider } from '@relay/engine';
import type { WindowLimiter } from '../lib/hourly-limiter.js';
import type { Logger } from '../observability/logger.js';
import type { CompileAnswer } from './compile-service.js';
import { fail, ok, type Result } from './result.js';

/** What the trial offers a caller who brings their own model key (REQ-653). */
export interface ByokSettings {
  /** `provider/model`, as the gateway's byok allowlist names them; the first is the default. */
  readonly models: readonly string[];
  /** Calls one caller (and one address) may make in an hour. */
  readonly callsPerHour: number;
  /** Calls in flight on this process at once, across every caller. */
  readonly concurrency: number;
  readonly timeoutMs: number;
  /** The chat answer's cap; a compile uses the compiler's own. */
  readonly chatMaxTokens: number;
}

/** A provider bound to the caller's key for one call, through the gateway's byok key. */
export type ByokProviderFor = (providerKey: string) => AiProvider;
/** The NL compiler on a provider and model the caller picked; nothing is saved. */
export type ByokCompile = (
  description: string,
  provider: AiProvider,
  model: string,
) => Promise<CompileAnswer>;

/** A caller's key and model, checked: what a compile or chat runs on. */
export interface ByokModel {
  readonly provider: AiProvider;
  readonly model: string;
}

// Printable ASCII with no spaces, as every provider key we offer is; the value is never echoed.
const PROVIDER_KEY = /^[\x21-\x7e]{8,512}$/;

export interface ByokService {
  readonly settings: ByokSettings;
  /** Whether the NL compiler is offered; the gateway chat always is. */
  readonly compilerOn: boolean;
  /** The caller's key and model checked against what this server offers. */
  modelFor(providerKey: string | undefined, model: string | undefined): Result<ByokModel>;
  /**
   * One slot for a call, counted against every key in `limitKeys` (a visitor, an address);
   * the caller must call the release it gets back once the call ends.
   */
  admit(limitKeys: readonly string[]): Result<() => void>;
  chat(on: ByokModel, prompt: string, log: Logger): Promise<Result<DemoChatResponse>>;
  compileDraft(
    on: ByokModel,
    description: string,
    log: Logger,
  ): Promise<Result<DemoCompileResponse>>;
}

/** A failed call says which class of failure it was and nothing the provider sent back. */
function upstreamFailure(err: unknown, log: Logger, what: string): Result<never> {
  if (!(err instanceof UpstreamError)) throw err;
  // The code and status only: a provider's 401 text can quote part of the caller's key.
  log.warn({ err_code: err.code, upstream_status: err.status ?? null }, `${what} failed`);
  const refused = err.status === 401 || err.status === 403;
  return fail(
    'model_upstream_failed',
    refused
      ? 'The model provider refused the key. Check it and try again.'
      : 'The model call failed or timed out. Nothing was kept; try again.',
  );
}

export function createByokService(deps: {
  readonly settings: ByokSettings;
  readonly providerFor: ByokProviderFor;
  readonly compile: ByokCompile | undefined;
  readonly limiter: WindowLimiter;
  readonly now?: () => number;
}): ByokService {
  const { settings } = deps;
  const now = deps.now ?? Date.now;
  let inFlight = 0;

  return {
    settings,
    compilerOn: deps.compile !== undefined,
    modelFor(providerKey, model) {
      if (providerKey === undefined || !PROVIDER_KEY.test(providerKey)) {
        return fail(
          'provider_key_required',
          'Send your model key in x-relay-provider-key: 8 to 512 characters with no spaces',
        );
      }
      const picked = model ?? settings.models[0];
      if (picked === undefined || !settings.models.includes(picked)) {
        return fail(
          'provider_key_required',
          `Pick one of the offered models: ${settings.models.join(', ')}`,
        );
      }
      return ok({ provider: deps.providerFor(providerKey), model: picked });
    },
    admit(limitKeys) {
      if (inFlight >= settings.concurrency) {
        return {
          ok: false,
          error: {
            code: 'queue_full',
            message: 'Too many model calls are running. Try again in a minute.',
            retryAfterSeconds: 30,
          },
        };
      }
      const taken = deps.limiter.take(limitKeys);
      if (!taken.ok) {
        return {
          ok: false,
          error: {
            code: 'rate_limited',
            message: 'The hourly limit for model calls is used up. Try again later.',
            retryAfterSeconds: taken.retryAfterSeconds,
          },
        };
      }
      inFlight += 1;
      let released = false;
      return ok(() => {
        if (released) return;
        released = true;
        inFlight -= 1;
      });
    },
    async chat(on, prompt, log) {
      const started = now();
      try {
        const res = await on.provider.complete(
          {
            model: on.model,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0,
            maxTokens: settings.chatMaxTokens,
            deadlineMs: settings.timeoutMs,
          },
          AbortSignal.timeout(settings.timeoutMs),
        );
        const meta = res.meta ?? {};
        return ok({
          answer: res.text,
          provider: meta['x-prism-provider'] ?? null,
          model: res.model,
          cost_usd: meta['x-prism-cost-usd'] ?? null,
          latency_ms: Math.max(0, Math.round(now() - started)),
          prompt_tokens: res.usage.prompt,
          completion_tokens: res.usage.completion,
        });
      } catch (err) {
        return upstreamFailure(err, log, 'byok chat');
      }
    },
    async compileDraft(on, description, log) {
      if (deps.compile === undefined) {
        return fail('feature_disabled', 'The NL compiler is not offered on this server');
      }
      let answer: CompileAnswer;
      try {
        answer = await deps.compile(description, on.provider, on.model);
      } catch (err) {
        return upstreamFailure(err, log, 'byok compile');
      }
      log.info({ kind: answer.kind, attempts: answer.attempts }, 'byok draft compiled');
      switch (answer.kind) {
        case 'workflow':
          return ok({
            // A fresh, checked copy: the compiler's answer is read-only and the draft is never saved.
            definition: WorkflowDefinition.parse(answer.definition),
            explanation: answer.explanation,
            warnings: [...answer.warnings],
            ...(answer.questions === undefined || answer.questions.length === 0
              ? {}
              : { questions: [...answer.questions] }),
          });
        case 'refusal':
          return ok({
            refusal: {
              reason: answer.reason,
              missing_capabilities: [...answer.missing_capabilities],
            },
          });
        case 'failed':
          return fail(
            'compile_failed',
            `The model's answer still broke ${String(answer.errors.length)} rule(s) after ${String(answer.attempts)} attempts`,
            answer.errors.map((e) => ({ code: e.code, path: e.path, message: e.message })),
          );
      }
    },
  };
}
