import type { CodeLanguage } from './prepare-source.js';
import type { CodeSeed } from './protocol.js';
import { runCode } from './run-code.js';

/** What a code step asks for; the same shape as the engine's `CodeRunRequest` port. */
export interface SandboxRunRequest {
  readonly source: string;
  readonly language: CodeLanguage;
  readonly input: unknown;
  readonly seed: CodeSeed | null;
  readonly limits?: { readonly timeMs?: number; readonly memoryBytes?: number };
}

export type SandboxRunOutcome =
  | { readonly ok: true; readonly output: unknown }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly message: string;
      readonly stack: string | null;
    };

/**
 * The engine's `CodeRunner` port on this sandbox, typed structurally so this package needn't
 * depend on the engine. The worker and the simulator both use it.
 */
export const sandboxCodeRunner = {
  async run(request: SandboxRunRequest): Promise<SandboxRunOutcome> {
    const result = await runCode({
      source: request.source,
      language: request.language,
      input: request.input,
      seed: request.seed,
      ...(request.limits === undefined ? {} : { limits: request.limits }),
    });
    if (result.ok) return { ok: true, output: result.output };
    const { reason, message, stack } = result.error;
    return { ok: false, reason, message, stack };
  },
};
