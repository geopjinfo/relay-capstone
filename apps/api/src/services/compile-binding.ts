import type { AiProvider, AiResponse, LoadedCatalogs } from '@relay/engine';
import { activeCatalog, compile, type CompileResult } from '@relay/nl-compiler';
import type { ApiConfig } from '../config.js';
import type { ByokCompile } from './byok-service.js';
import { newDraftIdentity, type CompileAnswer, type CompileFn } from './compile-service.js';

/** Reads a replayed answer's "Recorded on <slug>, <date>" label from its meta, if it has one. */
export type RecordedLabelOf = (response: AiResponse) => string | undefined;

/**
 * The NL compiler bound to its model, or nothing when NL_COMPILER_ENABLED is off (REQ-107). It
 * offers what this profile loaded: the pack, plus the extension catalog when one is (REQ-560).
 * main.ts builds the provider, since services reach clients only through ports.
 */
export function bindCompiler(
  ai: ApiConfig['compilerAi'],
  catalogs: LoadedCatalogs,
  provider: (ai: NonNullable<ApiConfig['compilerAi']>) => AiProvider,
  recordedLabelOf: RecordedLabelOf,
): { compile?: CompileFn } {
  if (ai === null) return {};
  const model = provider(ai);
  const catalog = activeCatalog(catalogs.pack, catalogs.extension);
  return {
    compile: (description, identity, onAnswer) =>
      labelledCompile(
        model,
        recordedLabelOf,
        (seen) =>
          compile(description, {
            ai: seen,
            catalog,
            model: ai.model,
            maxTokens: ai.maxTokens,
            timeoutMs: ai.timeoutMs,
            identity,
            questions: ai.questions,
          }),
        onAnswer,
      ),
  };
}

/**
 * Runs one compile and labels its result when the answer it kept was a replay (REQ-551), so the
 * console can say so. The last call wins: after a repair, the repaired answer is the one used.
 */
export async function labelledCompile(
  ai: AiProvider,
  recordedLabelOf: RecordedLabelOf,
  run: (ai: AiProvider) => Promise<CompileResult>,
  /** Sees each answer, a repair's included (REQ-754). */
  onAnswer?: (response: AiResponse) => void,
): Promise<CompileAnswer> {
  let recorded: string | undefined;
  const seen: AiProvider = {
    async complete(request, signal) {
      const response = await ai.complete(request, signal);
      onAnswer?.(response);
      recorded = recordedLabelOf(response);
      return response;
    },
  };
  const result = await run(seen);
  return recorded === undefined ? result : { ...result, recorded };
}

/**
 * The NL compiler on the caller's own key and model (REQ-653): the same catalog and prompt as the
 * platform's, a provider made for one call, and nothing written anywhere.
 */
export function bindByokCompile(
  catalogs: LoadedCatalogs,
  limits: { readonly maxTokens: number; readonly timeoutMs: number },
): ByokCompile {
  const catalog = activeCatalog(catalogs.pack, catalogs.extension);
  return (description, provider, model) =>
    compile(description, {
      ai: provider,
      catalog,
      model,
      maxTokens: limits.maxTokens,
      timeoutMs: limits.timeoutMs,
      identity: newDraftIdentity(),
      questions: true,
    });
}
