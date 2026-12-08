import { randomBytes } from 'node:crypto';
import { REDACTED } from '@relay/contract';
import { assertNever, UpstreamError } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { BuilderDraftView, BuilderService } from './builder-service.js';
import type { CompileAnswer, CompileFn } from './compile-service.js';
import { fail, ok, type Result } from './result.js';

export type DescribeOutcome =
  | {
      readonly kind: 'draft';
      readonly view: BuilderDraftView;
      readonly explanation: string;
      readonly warnings: readonly string[];
      readonly recorded?: string;
    }
  | {
      readonly kind: 'refusal';
      readonly reason: string;
      readonly missing_capabilities: readonly string[];
      readonly recorded?: string;
    };

export interface DescribeDraftService {
  /**
   * Compiles `description` into the builder draft of `workflowId` at revision `expected`
   * (REQ-562). Writes nothing else: the workflow keeps its definition, status and versions.
   */
  describe(
    workflowId: string,
    description: string,
    expected: number,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<DescribeOutcome>>;
}

export function createDescribeDraftService(deps: {
  readonly compile: CompileFn;
  readonly builder: Pick<BuilderService, 'get' | 'saveDraft'>;
  /** Tests pass a fixed one; otherwise a fresh webhook secret is drawn per call. */
  readonly newSecret?: () => string;
}): DescribeDraftService {
  const newSecret = deps.newSecret ?? (() => `whsec_${randomBytes(24).toString('base64url')}`);
  return {
    async describe(workflowId, description, expected, log, source) {
      const current = await deps.builder.get(workflowId);
      if (!current.ok) return current;
      const wf = current.value.workflow.definition;
      // The draft keeps the workflow's id and name. A secret it already has is left redacted, so
      // commit puts the stored one back and a webhook sender's secret keeps working.
      const identity = {
        id: wf.id,
        name: wf.name,
        webhookSecret: wf.trigger.secret === undefined ? newSecret() : REDACTED,
      };
      let result: CompileAnswer;
      try {
        // Outside any transaction: the model call can take seconds.
        result = await deps.compile(description, identity);
      } catch (err) {
        if (!(err instanceof UpstreamError)) throw err;
        log.warn({ err_code: err.code }, 'compile model call failed');
        return fail('compile_upstream_failed', `The model call failed: ${err.code}`);
      }
      log.info({ kind: result.kind, attempts: result.attempts }, 'description compiled to a draft');
      const recorded = result.recorded === undefined ? {} : { recorded: result.recorded };
      switch (result.kind) {
        case 'refusal':
          return ok({
            kind: 'refusal',
            reason: result.reason,
            missing_capabilities: result.missing_capabilities,
            ...recorded,
          });
        case 'failed':
          return fail(
            'compile_failed',
            `The model's answer still broke ${String(result.errors.length)} rule(s) after ${String(result.attempts)} attempts`,
            result.errors.map((e) => ({ code: e.code, path: e.path, message: e.message })),
          );
        case 'workflow': {
          // An empty layout: the canvas places nodes it has no position for.
          const saved = await deps.builder.saveDraft(
            workflowId,
            {
              definition: { ...result.definition },
              ui: { schema: 1, nodes: {}, notes: [], groups: [] },
            },
            expected,
            source,
          );
          if (!saved.ok) return saved;
          return ok({
            kind: 'draft',
            view: saved.value,
            explanation: result.explanation,
            warnings: result.warnings,
            ...recorded,
          });
        }
        default:
          return assertNever(result);
      }
    },
  };
}
