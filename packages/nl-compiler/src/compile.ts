import type { AiProvider, ChatMessage } from '@relay/engine';
import { asActive, type CatalogInput } from './active-catalog.js';
import { catalogDigest } from './digest.js';
import {
  conversation,
  PROMPT_VERSION,
  PROMPT_VERSION_QUESTIONS,
  promptVersion,
  type PromptOptions,
} from './prompt.js';
import {
  judge,
  secretsIn,
  type Candidate,
  type CompileIssue,
  type DraftIdentity,
} from './referee.js';

/**
 * Repair rounds after the first answer: each sends the rejected answer and its issues back.
 * Two, so a model that fixes one class of error per round still gets there; measured by the
 * eval (EXPERIMENTS.md), not tuned per environment, so it isn't an env var (D-232).
 */
export const MAX_REPAIRS = 2;

export type CompileResult =
  | (Extract<Candidate, { kind: 'workflow' }> & { readonly attempts: number })
  | (Extract<Candidate, { kind: 'refusal' }> & { readonly attempts: number })
  | {
      readonly kind: 'failed';
      readonly errors: readonly CompileIssue[];
      readonly attempts: number;
    };

export interface CompileDeps {
  readonly ai: AiProvider;
  /** The pack catalog alone (graded), or the active view with the extension (REQ-560). */
  readonly catalog: CatalogInput;
  readonly model: string;
  readonly maxTokens: number;
  /** Per model call; the whole compile can take (1 + maxRepairs) of these. */
  readonly timeoutMs: number;
  readonly identity: DraftIdentity;
  readonly maxRepairs?: number;
  /** Ask for clarifying questions (REQ-328); off keeps the v1 prompt byte for byte. */
  readonly questions?: boolean;
}

export { PROMPT_VERSION, PROMPT_VERSION_QUESTIONS, promptVersion, type PromptOptions };

/**
 * What a compile sends, with placeholders where the description and a rejected answer go, so a
 * published eval run can hash the exact wording it measured (REQ-563).
 */
export function promptTemplate(catalog: CatalogInput, options: PromptOptions = {}): ChatMessage[] {
  const active = asActive(catalog);
  return conversation(
    catalogDigest(active),
    active,
    '{{description}}',
    [{ answer: '{{answer}}', issues: [] }],
    options,
  );
}

/**
 * Description in, draft or refusal out. No database and no clock: the caller supplies the ids
 * and writes the result. Throws the provider's UpstreamError when a model call fails.
 */
export async function compile(description: string, deps: CompileDeps): Promise<CompileResult> {
  const active = asActive(deps.catalog);
  const digest = catalogDigest(active);
  const secrets = secretsIn(description);
  const maxRepairs = deps.maxRepairs ?? MAX_REPAIRS;
  const questions = deps.questions === true;
  const turns: { answer: string; issues: readonly CompileIssue[] }[] = [];
  for (let attempt = 1; ; attempt++) {
    const response = await deps.ai.complete(
      {
        model: deps.model,
        messages: conversation(digest, active, description, turns, { questions }),
        temperature: 0,
        maxTokens: deps.maxTokens,
        deadlineMs: deps.timeoutMs,
      },
      AbortSignal.timeout(deps.timeoutMs),
    );
    const judged = judge(response.text, {
      catalog: active,
      identity: deps.identity,
      secrets,
      questions,
    });
    if (judged.ok) return { ...judged.candidate, attempts: attempt };
    if (attempt > maxRepairs) return { kind: 'failed', errors: judged.issues, attempts: attempt };
    turns.push({ answer: response.text, issues: judged.issues });
  }
}
