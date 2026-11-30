import type { ErrorDetail } from '@relay/contract';
import type { PageKey, Repositories, UnitOfWork, WorkflowRecord } from '@relay/db';
import {
  validateDefinition,
  type Catalog,
  type PublishWarning,
  type WorkflowDefinition,
} from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { restoreRedacted } from '../lib/redact.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { decodePageCursor, encodePageCursor } from '../lib/page-cursor.js';

/** What controllers see of a stored workflow; they never import the db package. */
export type WorkflowView = WorkflowRecord;

/** What publish would answer, from the same validator over the same catalog (REQ-222). */
export interface ValidationView {
  readonly errors: readonly ErrorDetail[];
  readonly warnings: readonly PublishWarning[];
}

export interface PublishedWorkflow {
  readonly workflow: WorkflowRecord;
  readonly warnings: readonly PublishWarning[];
}

export interface WorkflowPageView {
  readonly workflows: readonly WorkflowRecord[];
  /** Pass back as `cursor`; null on the last page. */
  readonly nextCursor: string | null;
}

export interface WorkflowService {
  list(): Promise<Result<readonly WorkflowRecord[]>>;
  /** The keyset-paged list, newest first (REQ-225). */
  listPage(req: {
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<Result<WorkflowPageView>>;
  get(id: string): Promise<Result<WorkflowRecord>>;
  /** A draft holding the definition as sent; validation waits for publish (D-093). */
  create(
    definition: WorkflowDefinition,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<WorkflowRecord>>;
  /**
   * Replaces the definition. A published workflow moves back to draft (D-024), or with live edit
   * on keeps serving its published version while the draft changes (REQ-220).
   */
  update(
    id: string,
    definition: WorkflowDefinition,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<WorkflowRecord>>;
  /**
   * The one publish path: validates the stored draft and freezes it as the next version (REQ-220).
   * Rollback (REQ-221) and audit (REQ-215) go through here too.
   */
  publish(id: string, log: Logger, source: AuditSource): Promise<Result<PublishedWorkflow>>;
  /** Publish's checks on a definition that isn't stored; no transaction, no write (REQ-222). */
  validate(definition: WorkflowDefinition): ValidationView;
}

// The audit summary names the workflow and its status, never the definition (REQ-215).
const target = (wf: WorkflowRecord) =>
  ({ area: 'workflows', targetType: 'workflow', targetId: wf.id }) as const;

const notFound = (id: string) => fail('not_found', `Workflow ${id} not found`);
const placeholder = (path: string, reason: string) =>
  fail('invalid_request', `${path} is the redaction placeholder: ${reason}`, [
    {
      code: 'invalid_request',
      path,
      message: `[Redacted] here keeps a stored value only; ${reason}`,
    },
  ]);

export function createWorkflowService(deps: {
  readonly uow: UnitOfWork<Repositories>;
  readonly catalog: Catalog;
  /** `toWorkflowPageKey` from the db package: checks a decoded cursor's parts, null if forged. */
  readonly pageKey: (createdAt: string, id: string) => PageKey | null;
  /** RELAY_SECRETS: publish checks `{"$secret": ...}` references (REQ-223) and allows signing (REQ-224). */
  readonly secrets?: boolean;
  /** RELAY_TRIGGER_IDEMPOTENCY: a signed webhook may dedupe on `webhook-id` (REQ-224). */
  readonly webhookDedupe?: boolean;
  /** RELAY_LIVE_EDIT (REQ-220); off keeps D-024. */
  readonly liveEdit?: boolean;
}): WorkflowService {
  const { uow, catalog } = deps;
  const options = { secrets: deps.secrets === true, webhookDedupe: deps.webhookDedupe === true };
  return {
    list: () => uow.transaction(async (repos) => ok(await repos.workflows.list())),

    async listPage(req) {
      let after: PageKey | null = null;
      if (req.cursor !== undefined) {
        const parts = decodePageCursor('workflows', 2, req.cursor);
        after = parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
        if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
      }
      const query = { limit: req.limit, ...(after === null ? {} : { after }) };
      return uow.transaction(async (repos) => {
        const page = await repos.workflows.listPage(query);
        return ok({
          workflows: page.workflows,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor('workflows', [page.next.createdAt, page.next.id]),
        });
      });
    },

    get: (id) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        return wf === null ? notFound(id) : ok(wf);
      }),

    create: (definition, log, source) =>
      uow.transaction(async (repos) => {
        // A taken id is a 409 whatever the body holds.
        if ((await repos.workflows.get(definition.id)) !== null) {
          return fail('workflow_already_exists', `Workflow ${definition.id} already exists`);
        }
        const restored = restoreRedacted(definition, null);
        if (!restored.ok) return placeholder(restored.path, restored.reason);
        const res = await repos.workflows.create(restored.definition);
        if (res.kind === 'duplicate') {
          return fail('workflow_already_exists', `Workflow ${definition.id} already exists`);
        }
        await recordAudit(repos.audit, source, {
          ...target(res.workflow),
          action: 'created',
          summary: { after: { name: res.workflow.name, status: res.workflow.status } },
        });
        log.info({ workflow_id: definition.id }, 'workflow created');
        return ok(res.workflow);
      }),

    update: async (id, definition, log, source) => {
      // A pure input check, so it costs no transaction or pool connection.
      if (definition.id !== id) {
        return fail('invalid_request', `Body id ${definition.id} does not match path id ${id}`, [
          { code: 'invalid_request', path: 'body.id', message: 'must equal the path id' },
        ]);
      }
      return uow.transaction(async (repos) => {
        // A definition read back from a GET keeps its stored secrets where it says [Redacted].
        // Locked, so a concurrent rotation can't land between this read and the write and then
        // be overwritten with the old secret this request kept.
        const stored = await repos.workflows.getForUpdate(id);
        if (stored === null) return notFound(id);
        const restored = restoreRedacted(definition, stored.definition);
        if (!restored.ok) return placeholder(restored.path, restored.reason);
        const res = await repos.workflows.update(id, restored.definition, {
          keepPublished: deps.liveEdit === true,
        });
        if (res.kind === 'not_found') return notFound(id);
        await recordAudit(repos.audit, source, {
          ...target(res.workflow),
          action: 'updated',
          summary: {
            before: { name: stored.name, status: stored.status },
            after: { name: res.workflow.name, status: res.workflow.status },
          },
        });
        log.info({ workflow_id: id }, 'workflow updated');
        return ok(res.workflow);
      });
    },

    validate: (definition) => {
      const checked = validateDefinition(definition, catalog, options);
      return {
        errors: checked.ok ? [] : checked.errors.map((e) => ({ ...e })),
        warnings: checked.warnings,
      };
    },

    publish: (id, log, source) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        if (wf === null) return notFound(id);
        const checked = validateDefinition(wf.definition, catalog, options);
        if (!checked.ok) {
          const [first] = checked.errors;
          const details: ErrorDetail[] = checked.errors.map((e) => ({ ...e }));
          return fail(first.code, first.message, details);
        }
        const res = await repos.workflows.publish(id, wf.definition);
        if (res.kind === 'not_found') return notFound(id);
        if (res.kind === 'changed') {
          return fail('workflow_changed', `Workflow ${id} changed while publishing; publish again`);
        }
        await recordAudit(repos.audit, source, {
          ...target(res.workflow),
          action: 'published',
          summary: {
            before: { status: wf.status },
            after: { status: res.workflow.status, version: res.workflow.publishedVersion },
            new_version: res.newVersion,
            warnings: checked.warnings.length,
          },
        });
        log.info(
          {
            workflow_id: id,
            version: res.workflow.publishedVersion,
            new_version: res.newVersion,
            warnings: checked.warnings.length,
          },
          'workflow published',
        );
        return ok({ workflow: res.workflow, warnings: checked.warnings });
      }),
  };
}
