// The real model every published eval runs on (D-590, D-1780). The documented model stays
// gpt-4.1-mini-2025-04-14 until E-010 and E-011 have run on gpt-6-luna; `--candidate` runs that
// model, with reasoning off, so the switch can be made on recorded numbers.

export interface ModelPin {
  readonly name: 'pinned' | 'candidate';
  readonly baseUrl: string;
  readonly model: string;
  /** Sent as `reasoning_effort` only when set (REQ-288). */
  readonly reasoningEffort?: string;
}

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

export const PINNED_MODEL: ModelPin = {
  name: 'pinned',
  baseUrl: OPENAI_BASE_URL,
  model: 'gpt-4.1-mini-2025-04-14',
};

export const CANDIDATE_MODEL: ModelPin = {
  name: 'candidate',
  baseUrl: OPENAI_BASE_URL,
  model: 'gpt-6-luna',
  reasoningEffort: 'none',
};
