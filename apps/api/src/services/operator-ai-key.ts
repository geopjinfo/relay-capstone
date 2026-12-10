import type { OperatorUsage } from '@relay/db';
import type { AiResponse } from '@relay/engine';
import type { ApiConfig } from '../config.js';
import type { CompileFn } from './compile-service.js';
import { fail, type Result } from './result.js';

/**
 * Multi mode only: the api's own model calls (the NL compiler, knowledge-base embeddings) spend
 * the operator's key, so each asks whether the caller's org plan grants it and books what it
 * spent (REQ-754 part two, D-2235). Absent in single mode and for a recorded or mock provider.
 */
export interface OperatorKeyGate {
  /** The request's workspace's org plan sets `operator_ai_key: true`. */
  granted(): Promise<boolean>;
  /** Books the spend in the request's workspace, metered as `ai_operator_spend_micros`. */
  book(usage: OperatorUsage): Promise<void>;
}

/**
 * Which of the api's model calls spend the operator's key: in multi mode only, the compiler on a
 * live model and the openai embedder. A recorded compiler and the mock embedder spend nothing.
 */
export function operatorKeySpendFor(
  config: Pick<ApiConfig, 'tenancy' | 'compilerAi' | 'embeddings'>,
): { readonly compileModel: string | null; readonly embeddings: boolean } | null {
  if (config.tenancy !== 'multi') return null;
  return {
    compileModel: config.compilerAi?.mode === 'direct' ? config.compilerAi.model : null,
    embeddings: config.embeddings?.EMBEDDINGS_PROVIDER === 'openai',
  };
}

/** Thrown by a gated compile so each compile caller can answer ai_key_required. */
export class AiKeyRequiredError extends Error {
  constructor(what: string) {
    super(
      `${what} runs on the operator's model key, and this org's plan doesn't include it; ask the operator to grant operator_ai_key`,
    );
    this.name = 'AiKeyRequiredError';
  }
}

export const aiKeyRequired = <T>(err: AiKeyRequiredError): Result<T> =>
  fail('ai_key_required', err.message);

/**
 * The compiler behind the grant: refused before any call when the plan lacks it, and every call
 * it answered booked as operator spend, a failed compile's included.
 */
export function gatedCompile(compile: CompileFn, gate: OperatorKeyGate, model: string): CompileFn {
  return async (description, identity) => {
    if (!(await gate.granted())) throw new AiKeyRequiredError('The NL compiler');
    const answered: AiResponse[] = [];
    try {
      return await compile(description, identity, (r) => answered.push(r));
    } finally {
      for (const r of answered)
        await gate.book({
          origin: 'compile',
          ref: identity.id,
          model: r.model.length > 0 ? r.model : model,
          modelRequested: model,
          promptTokens: r.usage.prompt,
          completionTokens: r.usage.completion,
        });
    }
  };
}
