import { runCode, type CodeError } from '@relay/code-sandbox';
import type { CodeRunner, CodeRunOutcome } from '@relay/engine';

function failed(error: CodeError): CodeRunOutcome {
  return { ok: false, reason: error.reason, message: error.message, stack: error.stack };
}

/** The engine's code port on the QuickJS sandbox; types are stripped in the step's own thread. */
export const sandboxCodeRunner: CodeRunner = {
  async run(request) {
    const result = await runCode({
      source: request.source,
      language: request.language,
      input: request.input,
      seed: request.seed,
    });
    return result.ok ? { ok: true, output: result.output } : failed(result.error);
  },
};
