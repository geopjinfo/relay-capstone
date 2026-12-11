import { randomBytes } from 'node:crypto';
import { newWebhookSecret } from '../lib/tokens.js';
import type { WorkflowRecord } from '@relay/db';
import { assertNever, UpstreamError, type AiResponse } from '@relay/engine';
import type { CompileResult, DraftIdentity } from '@relay/nl-compiler';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { AiKeyRequiredError, aiKeyRequired } from './operator-ai-key.js';
import { fail, ok, type Result } from './result.js';
import type { WorkflowService } from './workflow-service.js';

/** A compile result, with the recorded answer's label when the model's answer was a replay (REQ-551). */
export type CompileAnswer = CompileResult & { readonly recorded?: string };

/**
 * The compiler with its model already bound; main.ts builds it (addons.md section 2). `onAnswer`
 * sees each model answer, so a metered caller can book it (REQ-754).
 */
export type CompileFn = (
  description: string,
  identity: DraftIdentity,
  onAnswer?: (response: AiResponse) => void,
) => Promise<CompileAnswer>;

export type CompileOutcome =
  | {
      readonly kind: 'draft';
      readonly workflow: WorkflowRecord;
      readonly explanation: string;
      readonly warnings: readonly string[];
      /** Choices the description left open, when NL_COMPILER_QUESTIONS is on (REQ-328). */
      readonly questions: readonly string[];
      /** "Recorded on <slug>, <date>" when the answer was replayed (REQ-551). */
      readonly recorded?: string;
    }
  | {
      readonly kind: 'refusal';
      readonly reason: string;
      readonly missing_capabilities: readonly string[];
      readonly recorded?: string;
    };

export interface CompileService {
  /** A compiled draft is created as `source`, so it is audited like POST /workflows. */
  compile(description: string, log: Logger, source: AuditSource): Promise<Result<CompileOutcome>>;
}

/**
 * The server's identity for a new draft (REQ-105). Random, so neither the model nor the
 * description can choose or predict the id or the webhook secret.
 */
export function newDraftIdentity(): DraftIdentity {
  const id = `wf_nl_${randomBytes(6).toString('hex')}`;
  return {
    id,
    name: `Compiled workflow ${id}`,
    webhookSecret: newWebhookSecret(),
  };
}

export function createCompileService(deps: {
  readonly compile: CompileFn;
  readonly workflows: Pick<WorkflowService, 'create'>;
  /** Tests pass a fixed one; the product draws a random one per call. */
  readonly identity?: () => DraftIdentity;
}): CompileService {
  const identity = deps.identity ?? newDraftIdentity;
  return {
    async compile(description, log, source) {
      let result: CompileAnswer;
      try {
        result = await deps.compile(description, identity());
      } catch (err) {
        if (err instanceof AiKeyRequiredError) return aiKeyRequired(err);
        if (!(err instanceof UpstreamError)) throw err;
        log.warn({ err_code: err.code }, 'compile model call failed');
        return fail('compile_upstream_failed', `The model call failed: ${err.code}`);
      }
      log.info({ kind: result.kind, attempts: result.attempts }, 'workflow compiled');
      switch (result.kind) {
        case 'refusal':
          return ok({
            kind: 'refusal',
            reason: result.reason,
            missing_capabilities: result.missing_capabilities,
            ...recordedOf(result),
          });
        case 'failed':
          return fail(
            'compile_failed',
            `The model's answer still broke ${String(result.errors.length)} rule(s) after ${String(result.attempts)} attempts`,
            result.errors.map((e) => ({ code: e.code, path: e.path, message: e.message })),
          );
        case 'workflow': {
          // The same path as POST /workflows, so a compiled draft is an ordinary draft (REQ-106).
          const created = await deps.workflows.create(result.definition, log, source);
          if (!created.ok) return created;
          return ok({
            kind: 'draft',
            workflow: created.value,
            explanation: result.explanation,
            warnings: result.warnings,
            questions: result.questions ?? [],
            ...recordedOf(result),
          });
        }
        default:
          return assertNever(result);
      }
    },
  };
}

function recordedOf(answer: CompileAnswer): { readonly recorded?: string } {
  return answer.recorded === undefined ? {} : { recorded: answer.recorded };
}
