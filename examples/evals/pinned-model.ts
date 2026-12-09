import type { ReasoningEffort } from '@relay/clients';

// The real model every published eval runs on (D-590, D-1780, D-1778): gpt-6-luna with reasoning
// off since E-010b and E-011b passed on it (D-1910). It is reached through OpenRouter when
// OPENROUTER_API_KEY is set, else straight at OpenAI.

/** OpenRouter's provider routing object, the D9 pin (REQ-288, REQ-550). */
export interface ProviderPin {
  readonly only: readonly string[];
  readonly allow_fallbacks: false;
  readonly data_collection: 'deny';
}

export interface ModelPin {
  readonly name: 'pinned' | 'mock';
  /** Who serves the call: OpenRouter, OpenAI directly, or the pack's mock. */
  readonly provider: 'openrouter' | 'openai' | 'mock';
  readonly baseUrl: string;
  readonly model: string;
  /** Sent as `reasoning_effort` only when set (REQ-288). */
  readonly reasoningEffort?: ReasoningEffort;
  /** Sent as `provider` on every call; set exactly when the base URL is OpenRouter. */
  readonly routing?: ProviderPin;
}

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/** OpenAI serves both models itself, and keeps nothing for training (D-590). */
export const D9_PIN: ProviderPin = {
  only: ['openai'],
  allow_fallbacks: false,
  data_collection: 'deny',
};

// Reasoning stays off: E-010b and E-011b measured luna that way, and it keeps answers fast and cheap.
export const PINNED_MODEL: ModelPin = {
  name: 'pinned',
  provider: 'openai',
  baseUrl: OPENAI_BASE_URL,
  model: 'gpt-6-luna',
  reasoningEffort: 'none',
};

// OpenRouter names a model by its canonical slug, which stands for one snapshot
// (openai/gpt-6-luna is gpt-6-luna-20260922), and its answers may carry the dated name, which
// eval:publish accepts as the same model.
export const OPENROUTER_PINNED_MODEL: ModelPin = {
  name: 'pinned',
  provider: 'openrouter',
  baseUrl: OPENROUTER_BASE_URL,
  model: 'openai/gpt-6-luna',
  reasoningEffort: 'none',
  routing: D9_PIN,
};

/**
 * The pack's mock provider as compose publishes it, for `eval:real --mock` (D-1777): a dry run of
 * every step without a key. Its answers are not a result.
 */
export const MOCK_MODEL: ModelPin = {
  name: 'mock',
  provider: 'mock',
  baseUrl: 'http://127.0.0.1:9001/v1',
  model: 'alpha-small',
};

/** The pin for a run: OpenRouter when its key is there, else OpenAI directly. */
export function pinFor(viaOpenRouter: boolean): ModelPin {
  return viaOpenRouter ? OPENROUTER_PINNED_MODEL : PINNED_MODEL;
}

/** AI_PROVIDER_ROUTING as the worker and eval:publish read it: blank is no pin. */
export const routingEnv = (pin: ModelPin): string =>
  pin.routing === undefined ? '' : JSON.stringify(pin.routing);
