import type { AiProvider, AiResponse, LoadedCatalogs } from '@relay/engine';
import { activeCatalog, compile, type CompileResult } from '@relay/nl-compiler';
import type { ApiConfig } from '../config.js';
import type { CompileAnswer, CompileFn } from './compile-service.js';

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
    compile: (description, identity) =>
      labelledCompile(model, recordedLabelOf, (seen) =>
        compile(description, {
          ai: seen,
          catalog,
          model: ai.model,
          maxTokens: ai.maxTokens,
          timeoutMs: ai.timeoutMs,
          identity,
          questions: ai.questions,
        }),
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
): Promise<CompileAnswer> {
  let recorded: string | undefined;
  const seen: AiProvider = {
    async complete(request, signal) {
      const response = await ai.complete(request, signal);
      recorded = recordedLabelOf(response);
      return response;
    },
  };
  const result = await run(seen);
  return recorded === undefined ? result : { ...result, recorded };
}
