// The real model every published eval runs on (D-590, D-1780, D-1778). The documented model stays
// gpt-4.1-mini-2025-04-14 until E-010 and E-011 have run on gpt-6-luna; `--candidate` runs that
// model, with reasoning off, so the switch can be made on recorded numbers. Each model is reached
// through OpenRouter when OPENROUTER_API_KEY is set, else straight at OpenAI.

/** OpenRouter's provider routing object, the D9 pin (REQ-288, REQ-550). */
export interface ProviderPin {
  readonly only: readonly string[];
  readonly allow_fallbacks: false;
  readonly data_collection: 'deny';
}

export interface ModelPin {
  readonly name: 'pinned' | 'candidate' | 'mock';
  /** Who serves the call: OpenRouter, OpenAI directly, or the pack's mock. */
  readonly provider: 'openrouter' | 'openai' | 'mock';
  readonly baseUrl: string;
  readonly model: string;
  /** Sent as `reasoning_effort` only when set (REQ-288). */
  readonly reasoningEffort?: string;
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

export const PINNED_MODEL: ModelPin = {
  name: 'pinned',
  provider: 'openai',
  baseUrl: OPENAI_BASE_URL,
  model: 'gpt-4.1-mini-2025-04-14',
};

export const CANDIDATE_MODEL: ModelPin = {
  name: 'candidate',
  provider: 'openai',
  baseUrl: OPENAI_BASE_URL,
  model: 'gpt-6-luna',
  reasoningEffort: 'none',
};

// OpenRouter names a model by its canonical slug, which stands for one snapshot
// (openai/gpt-4.1-mini is gpt-4.1-mini-2025-04-14, openai/gpt-6-luna is gpt-6-luna-20260922),
// and its answers may carry the dated name, which eval:publish accepts as the same model.
export const OPENROUTER_PINNED_MODEL: ModelPin = {
  name: 'pinned',
  provider: 'openrouter',
  baseUrl: OPENROUTER_BASE_URL,
  model: 'openai/gpt-4.1-mini',
  routing: D9_PIN,
};

export const OPENROUTER_CANDIDATE_MODEL: ModelPin = {
  name: 'candidate',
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
export function pinFor(name: 'pinned' | 'candidate', viaOpenRouter: boolean): ModelPin {
  if (viaOpenRouter)
    return name === 'pinned' ? OPENROUTER_PINNED_MODEL : OPENROUTER_CANDIDATE_MODEL;
  return name === 'pinned' ? PINNED_MODEL : CANDIDATE_MODEL;
}

/** AI_PROVIDER_ROUTING as the worker and eval:publish read it: blank is no pin. */
export const routingEnv = (pin: ModelPin): string =>
  pin.routing === undefined ? '' : JSON.stringify(pin.routing);
