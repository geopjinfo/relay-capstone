import { prepareSource, runCode, type CodeError } from '@relay/code-sandbox';
import type { CodeRunner, CodeRunOutcome } from '@relay/engine';

function failed(error: CodeError): CodeRunOutcome {
  return { ok: false, reason: error.reason, message: error.message, stack: error.stack };
}

/** The worker's CodeRunner (REQ-497): each call runs in its own WASM sandbox thread (D-951). */
export const sandboxCodeRunner: CodeRunner = {
  async run(request): Promise<CodeRunOutcome> {
    // Publish compiled it already; this only repeats a pure, millisecond transform.
    const prepared = prepareSource(request.source, request.language);
    if (!prepared.ok) return failed(prepared.error);
    const result = await runCode({
      source: prepared.source,
      input: request.input,
      seed: request.seed,
    });
    return result.ok ? { ok: true, output: result.output } : failed(result.error);
  },
};
