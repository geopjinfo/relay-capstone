import { randomBytes } from 'node:crypto';
import { REDACTED } from '@relay/contract';
import { assertNever, UpstreamError, type WorkflowDefinition } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { BuilderDraftView, BuilderService } from './builder-service.js';
import type { CompileAnswer, CompileFn } from './compile-service.js';
import { AiKeyRequiredError, aiKeyRequired } from './operator-ai-key.js';
import { fail, ok, type Result } from './result.js';

export type DescribeOutcome =
  | {
      readonly kind: 'draft';
      readonly view: BuilderDraftView;
      readonly explanation: string;
      readonly warnings: readonly string[];
      readonly questions: readonly string[];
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
  readonly builder: Pick<BuilderService, 'get' | 'getDraft' | 'saveDraft'>;
  readonly newSecret?: () => string;
}): DescribeDraftService {
  const newSecret = deps.newSecret ?? (() => `whsec_${randomBytes(24).toString('base64url')}`);
  return {
    async describe(workflowId, description, expected, log, source) {
      const current = await deps.builder.get(workflowId);
      if (!current.ok) return current;
      const wf = current.value.workflow.definition;
      // Checked before the model is paid for; the save checks it again.
      const open = await deps.builder.getDraft(workflowId);
      if (!open.ok) return open;
      const at = open.value.draft?.revision ?? 0;
      if (at !== expected) {
        return fail(
          'revision_conflict',
          `The builder draft of ${workflowId} is at revision ${String(at)}, not ${String(expected)}`,
        );
      }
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
        if (err instanceof AiKeyRequiredError) return aiKeyRequired(err);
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
          const { trigger, dropped } = keepTriggerSettings(wf.trigger, result.definition.trigger);
          // The layout the editor had (the open draft's, else the workflow's), so commit keeps
          // labels, notes and groups; steps it has no position for are placed by the canvas.
          const ui = open.value.draft?.ui ?? current.value.ui;
          // `basedOn` refuses a save over a workflow that changed during the model call, whose
          // name or secret the draft would otherwise put back on commit.
          const saved = await deps.builder.saveDraft(
            workflowId,
            {
              definition: { ...result.definition, trigger },
              ui,
            },
            expected,
            source,
            wf,
          );
          if (!saved.ok) return saved;
          return ok({
            kind: 'draft',
            view: saved.value,
            explanation: result.explanation,
            warnings:
              dropped.length === 0
                ? result.warnings
                : [
                    ...result.warnings,
                    `The trigger is now ${trigger.type}, so its ${wf.trigger.type} settings (${dropped.join(', ')}) were not kept`,
                  ],
            questions: result.questions ?? [],
            ...recorded,
          });
        }
        default:
          return assertNever(result);
      }
    },
  };
}

type Trigger = WorkflowDefinition['trigger'];

/**
 * The model only chooses the trigger type (and a schedule's cron). Everything else the workflow
 * set on the same type, such as webhook signing and dedupe or a schedule's timezone, is kept, so
 * describing new steps never weakens how the trigger is checked. Settings of another type can't
 * apply and are named instead.
 */
export function keepTriggerSettings(
  stored: Trigger,
  compiled: Trigger,
): { readonly trigger: Trigger; readonly dropped: readonly string[] } {
  if (stored.type === compiled.type) return { trigger: { ...stored, ...compiled }, dropped: [] };
  // Priority means the same on every trigger type, so it survives a type change.
  const { priority } = stored;
  const dropped = Object.keys(stored).filter(
    (k) => k !== 'type' && k !== 'secret' && k !== 'priority',
  );
  return { trigger: priority === undefined ? compiled : { ...compiled, priority }, dropped };
}
