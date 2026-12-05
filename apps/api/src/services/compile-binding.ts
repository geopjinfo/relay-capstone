import type { AiProvider, LoadedCatalogs } from '@relay/engine';
import { activeCatalog, compile } from '@relay/nl-compiler';
import type { ApiConfig } from '../config.js';
import type { CompileFn } from './compile-service.js';

/**
 * The NL compiler bound to its model, or nothing when NL_COMPILER_ENABLED is off (REQ-107). It
 * offers what this profile loaded: the pack, plus the extension catalog when one is (REQ-560).
 * main.ts builds the provider, since services reach clients only through ports.
 */
export function bindCompiler(
  ai: ApiConfig['compilerAi'],
  catalogs: LoadedCatalogs,
  provider: (ai: NonNullable<ApiConfig['compilerAi']>) => AiProvider,
): { compile?: CompileFn } {
  if (ai === null) return {};
  const model = provider(ai);
  const catalog = activeCatalog(catalogs.pack, catalogs.extension);
  return {
    compile: (description, identity) =>
      compile(description, {
        ai: model,
        catalog,
        model: ai.model,
        maxTokens: ai.maxTokens,
        timeoutMs: ai.timeoutMs,
        identity,
      }),
  };
}
