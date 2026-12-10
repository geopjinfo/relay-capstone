import type { OperatorAiKeyGrants } from '@relay/db';
import type { AiProvider, StepResult } from '@relay/engine';

type Failed = Extract<StepResult, { kind: 'failed' }>;

/** Which key an unrouted model step of a multi-mode tenant runs on (REQ-754, D-2186). */
export type AiKeyChoice =
  | { readonly kind: 'operator' }
  | { readonly kind: 'mock'; readonly provider: AiProvider }
  | { readonly kind: 'refused'; readonly result: Failed };

/**
 * Built only in multi mode on a worker whose own provider spends a real key (direct or prism).
 * A routed step runs on the workspace's own key and never asks; single mode never builds one.
 */
export interface AiKeyPolicy {
  choose(workspaceId: string): Promise<AiKeyChoice>;
}

// Shared by every refused step, so frozen all the way down: no caller can change another's result.
const refused: AiKeyChoice = Object.freeze({
  kind: 'refused',
  result: Object.freeze({
    kind: 'failed',
    class: 'permanent',
    error: Object.freeze({
      code: 'ai_key_required',
      message:
        "the org's plan doesn't include the operator's model key: route this step through the workspace's own key (ai_routes), or ask the operator to grant it",
    }),
  }),
});

/**
 * The operator's key when the org's plan grants it, else the tenant mock when the worker has one,
 * else a permanent refusal before any call. A failed read throws, as the run key read does, so the
 * attempt is retried rather than decided on a guess.
 */
export function createAiKeyPolicy(deps: {
  readonly grants: OperatorAiKeyGrants;
  readonly mock: AiProvider | null;
}): AiKeyPolicy {
  return {
    async choose(workspaceId) {
      if (await deps.grants.granted(workspaceId)) return { kind: 'operator' };
      return deps.mock === null ? refused : { kind: 'mock', provider: deps.mock };
    },
  };
}
