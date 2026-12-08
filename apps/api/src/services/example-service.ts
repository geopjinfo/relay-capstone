import { EXAMPLE_TEMPLATES, type ExampleKeptReason } from '@relay/contract';
import type {
  AuditRepository,
  ExampleRemoval,
  ExampleRepository,
  ExampleWorkflow,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import type { TemplateService } from './template-service.js';

export interface ExampleRepositories {
  readonly examples: ExampleRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface LoadedExample {
  readonly workflowId: string;
  readonly templateId: string;
  readonly webhookSecret: string | null;
}

export interface ExampleLoad {
  readonly loaded: readonly LoadedExample[];
  readonly skipped: readonly string[];
  readonly unavailable: readonly string[];
}

export interface ExampleRemove {
  readonly removed: readonly string[];
  readonly kept: readonly { readonly workflowId: string; readonly reason: ExampleKeptReason }[];
}

/** Example workflows (REQ-346): load the showcase templates as drafts, list them, take them away. */
export interface ExampleService {
  list(): Promise<Result<readonly ExampleWorkflow[]>>;
  load(log: Logger, source: AuditSource): Promise<Result<ExampleLoad>>;
  removeAll(log: Logger, source: AuditSource): Promise<Result<ExampleRemove>>;
}

const kept = (r: ExampleRemoval): r is ExampleKeptReason =>
  r === 'published' || r === 'has_runs' || r === 'edited' || r === 'configured';

export function createExampleService(deps: {
  readonly uow: UnitOfWork<ExampleRepositories>;
  readonly templates: Pick<TemplateService, 'get' | 'instantiate'>;
}): ExampleService {
  const { uow } = deps;
  return {
    list: () => uow.transaction(async (repos) => ok(await repos.examples.list())),

    async load(log, source) {
      const already = await uow.transaction(async (repos) =>
        ok(await repos.examples.loadedTemplates()),
      );
      if (!already.ok) return already;
      const loaded: LoadedExample[] = [];
      const skipped: string[] = [];
      const unavailable: string[] = [];
      for (const templateId of EXAMPLE_TEMPLATES) {
        if (already.value.has(templateId)) {
          skipped.push(templateId);
          continue;
        }
        if (!(await deps.templates.get(templateId)).ok) {
          unavailable.push(templateId);
          continue;
        }
        // The tag goes in the draft's own transaction, so a draft is never left untagged. When a
        // concurrent load tagged this template first, the failure rolls this draft back.
        const race = { lost: false };
        const made = await deps.templates.instantiate(
          templateId,
          { id: `example_${templateId}` },
          log,
          source,
          async (repos, workflow) => {
            if (await repos.examples.tag(workflow.id, templateId)) return ok(undefined);
            race.lost = true;
            return fail('revision_conflict', `Template ${templateId} is already loaded`);
          },
        );
        if (!made.ok) {
          if (race.lost) {
            skipped.push(templateId);
            continue;
          }
          return made;
        }
        loaded.push({
          workflowId: made.value.workflow.id,
          templateId,
          webhookSecret: made.value.webhookSecret,
        });
      }
      log.info({ loaded: loaded.length, skipped, unavailable }, 'example workflows loaded');
      return ok({ loaded, skipped, unavailable });
    },

    async removeAll(log, source) {
      const listed = await uow.transaction(async (repos) => ok(await repos.examples.list()));
      if (!listed.ok) return listed;
      const removed: string[] = [];
      const keptRows: { workflowId: string; reason: ExampleKeptReason }[] = [];
      // One transaction per workflow, so one that is busy doesn't hold the others' locks.
      for (const example of listed.value) {
        const out = await uow.transaction(async (repos) => {
          const outcome = await repos.examples.remove(example.workflowId);
          if (outcome === 'removed') {
            await recordAudit(repos.audit, source, {
              area: 'workflows',
              action: 'deleted',
              targetType: 'workflow',
              targetId: example.workflowId,
              summary: { before: { name: example.name, example_of: example.templateId } },
            });
          }
          return ok(outcome);
        });
        if (!out.ok) return out;
        if (out.value === 'removed') removed.push(example.workflowId);
        else if (kept(out.value))
          keptRows.push({ workflowId: example.workflowId, reason: out.value });
        // not_found and not_example: gone or untagged since the list was read, nothing to say.
      }
      log.info({ removed: removed.length, kept: keptRows.length }, 'example workflows removed');
      return ok({ removed, kept: keptRows });
    },
  };
}
