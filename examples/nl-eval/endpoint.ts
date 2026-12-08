import {
  REASONING_EFFORTS,
  type OpenAiCompatibleConfig,
  type ReasoningEffort,
} from '@relay/clients';
import type { AiProvider } from '@relay/engine';
import { SuiteError } from './suites.js';

// The endpoint `pnpm eval:nl` calls, built once so the report records the same provider pin the
// requests carried (REQ-563); a published run is checked against it.

type Env = Readonly<Record<string, string | undefined>>;

/** AI_PROVIDER_ROUTING as the worker reads it: unset or blank is no pin, else a JSON object. */
export function routingFrom(env: Env): Readonly<Record<string, unknown>> | null {
  const text = env.AI_PROVIDER_ROUTING ?? '';
  if (text.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new SuiteError('AI_PROVIDER_ROUTING must be a JSON object');
  return Object.fromEntries(Object.entries(parsed));
}

/** AI_REASONING_EFFORT as the worker sends it (REQ-288, D-590): unset or blank sends none. */
export function reasoningFrom(env: Env): ReasoningEffort | null {
  const text = (env.AI_REASONING_EFFORT ?? '').trim();
  if (text === '') return null;
  // The worker refuses anything else at start, so the eval does too, before the first call.
  const effort = REASONING_EFFORTS.find((e) => e === text);
  if (effort === undefined)
    throw new SuiteError(`AI_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(', ')}`);
  return effort;
}

export function providerConfig(
  baseUrl: string,
  apiKey: string,
  routing: Readonly<Record<string, unknown>> | null,
  reasoningEffort: ReasoningEffort | null = null,
): OpenAiCompatibleConfig {
  return {
    baseUrl,
    apiKey,
    maxResponseBytes: 1_048_576,
    ...(routing === null ? {} : { routing }),
    ...(reasoningEffort === null ? {} : { reasoningEffort }),
  };
}

/** Wraps a provider to keep every model the endpoint said answered, sorted for the report. */
export function recordingModels(inner: AiProvider): {
  readonly ai: AiProvider;
  readonly models: () => string[];
} {
  const seen = new Set<string>();
  return {
    ai: {
      async complete(request, signal) {
        const response = await inner.complete(request, signal);
        seen.add(response.model);
        return response;
      },
    },
    models: () => [...seen].sort(),
  };
}
