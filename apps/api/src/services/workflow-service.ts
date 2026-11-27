import type { ErrorDetail } from '@relay/contract';
import type { Repositories, UnitOfWork, WorkflowRecord } from '@relay/db';
import {
  validateDefinition,
  type Catalog,
  type PublishWarning,
  type WorkflowDefinition,
} from '@relay/engine';
import { restoreRedacted } from '../lib/redact.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';

/** What controllers see of a stored workflow; they never import the db package. */
export type WorkflowView = WorkflowRecord;

export interface PublishedWorkflow {
  readonly workflow: WorkflowRecord;
  readonly warnings: readonly PublishWarning[];
}

export interface WorkflowService {
  list(): Promise<Result<readonly WorkflowRecord[]>>;
  get(id: string): Promise<Result<WorkflowRecord>>;
  /** A draft holding the definition as sent; validation waits for publish (D-093). */
  create(definition: WorkflowDefinition, log: Logger): Promise<Result<WorkflowRecord>>;
  /** Replaces the definition; a published workflow moves back to draft (D-024). */
  update(id: string, definition: WorkflowDefinition, log: Logger): Promise<Result<WorkflowRecord>>;
  publish(id: string, log: Logger): Promise<Result<PublishedWorkflow>>;
}

const notFound = (id: string) => fail('not_found', `Workflow ${id} not found`);
const placeholder = (path: string) =>
  fail('invalid_request', `${path} is the redaction placeholder with no stored value behind it`, [
    { code: 'invalid_request', path, message: 'send the real value' },
  ]);

export function createWorkflowService(deps: {
  readonly uow: UnitOfWork<Repositories>;
  readonly catalog: Catalog;
}): WorkflowService {
  const { uow, catalog } = deps;
  return {
    list: () => uow.transaction(async (repos) => ok(await repos.workflows.list())),

    get: (id) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        return wf === null ? notFound(id) : ok(wf);
      }),

    create: (definition, log) =>
      uow.transaction(async (repos) => {
        const restored = restoreRedacted(definition, null);
        if (!restored.ok) return placeholder(restored.path);
        const res = await repos.workflows.create(restored.definition);
        if (res.kind === 'duplicate') {
          return fail('workflow_already_exists', `Workflow ${definition.id} already exists`);
        }
        log.info({ workflow_id: definition.id }, 'workflow created');
        return ok(res.workflow);
      }),

    update: async (id, definition, log) => {
      // A pure input check, so it costs no transaction or pool connection.
      if (definition.id !== id) {
        return fail('invalid_request', `Body id ${definition.id} does not match path id ${id}`, [
          { code: 'invalid_request', path: 'body.id', message: 'must equal the path id' },
        ]);
      }
      return uow.transaction(async (repos) => {
        // A definition read back from a GET keeps its stored secrets where it says [Redacted].
        const stored = await repos.workflows.get(id);
        if (stored === null) return notFound(id);
        const restored = restoreRedacted(definition, stored.definition);
        if (!restored.ok) return placeholder(restored.path);
        const res = await repos.workflows.update(id, restored.definition);
        if (res.kind === 'not_found') return notFound(id);
        log.info({ workflow_id: id }, 'workflow updated');
        return ok(res.workflow);
      });
    },

    publish: (id, log) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        if (wf === null) return notFound(id);
        const checked = validateDefinition(wf.definition, catalog);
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
        log.info({ workflow_id: id, warnings: checked.warnings.length }, 'workflow published');
        return ok({ workflow: res.workflow, warnings: checked.warnings });
      }),
  };
}
