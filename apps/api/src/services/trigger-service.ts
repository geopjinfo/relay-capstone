import { randomBytes, randomUUID } from 'node:crypto';
import type {
  JobRepository,
  RunRepository,
  TriggerType,
  UnitOfWork,
  WorkflowRecord,
  WorkflowRepository,
} from '@relay/db';
import { secretEquals } from '../lib/secret-compare.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result, type ServiceFailure } from './result.js';

export interface QueuedRun {
  readonly runId: string;
}

export interface TriggerService {
  /** `POST /workflows/{id}/trigger`, behind the Bearer check (REQ-006). */
  manual(
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
    log: Logger,
  ): Promise<Result<QueuedRun>>;
  /** `POST /hooks/{id}`: the secret is the only credential (REQ-005, SAD 9a). */
  webhook(
    workflowId: string,
    secret: string | undefined,
    body: Readonly<Record<string, unknown>>,
    log: Logger,
  ): Promise<Result<QueuedRun>>;
}

/** `run_` + a random UUID, so an id never repeats, even after a wipe (SAD 7, 9c). */
export const newRunId = (): string => `run_${randomUUID()}`;
/** A W3C trace id, generated even with tracing off so every log line of the run shares it (SAD 12). */
export const newTraceId = (): string => randomBytes(16).toString('hex');

// One message for both, so the hooks route doesn't tell an unknown id from a manual workflow.
const noWebhook = (id: string): ServiceFailure => ({
  code: 'not_found',
  message: `No webhook for workflow ${id}`,
});

/** Checks a webhook request against the workflow as stored; secret first, then status (9a). */
function checkWebhook(
  wf: WorkflowRecord | null,
  workflowId: string,
  secret: string | undefined,
): ServiceFailure | null {
  const trigger = wf?.definition.trigger;
  if (wf === null || trigger?.type !== 'webhook' || trigger.secret === undefined) {
    return noWebhook(workflowId);
  }
  if (secret === undefined || secret === '') {
    return { code: 'webhook_secret_missing', message: 'X-Relay-Secret header is required' };
  }
  // Neither the sent nor the stored value goes into the message (REQ-045).
  if (!secretEquals(secret, trigger.secret)) {
    return { code: 'webhook_secret_invalid', message: 'X-Relay-Secret does not match' };
  }
  return null;
}

/** Only what a trigger touches, so a unit test can fake it (the full set satisfies it). */
export interface TriggerRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly runs: Pick<RunRepository, 'createQueued'>;
  readonly jobs: Pick<JobRepository, 'enqueue'>;
}

export function createTriggerService(deps: {
  readonly uow: UnitOfWork<TriggerRepositories>;
  readonly runId?: () => string;
  readonly traceId?: () => string;
}): TriggerService {
  const runId = deps.runId ?? newRunId;
  const traceId = deps.traceId ?? newTraceId;

  /** One transaction: read the workflow, check it, insert the run and its job (SAD 9a). */
  const attempt = (
    workflowId: string,
    triggerType: TriggerType,
    input: Readonly<Record<string, unknown>>,
    check: (wf: WorkflowRecord | null) => ServiceFailure | null,
    log: Logger,
  ): Promise<Result<QueuedRun>> =>
    deps.uow.transaction(async (repos) => {
      const wf = await repos.workflows.get(workflowId);
      const refused = check(wf);
      if (refused !== null) return { ok: false, error: refused };
      if (wf === null) return fail('not_found', `Workflow ${workflowId} not found`);
      if (wf.status !== 'published') {
        return fail('workflow_not_published', `Workflow ${workflowId} is not published`);
      }
      const id = runId();
      const trace = traceId();
      const created = await repos.runs.createQueued({
        runId: id,
        workflowId,
        snapshot: wf.definition,
        triggerType,
        input,
        traceId: trace,
        traceParent: null,
      });
      if (created.kind === 'not_published') {
        return fail('workflow_not_published', `Workflow ${workflowId} is not published`);
      }
      if (created.kind === 'changed') {
        return fail('workflow_changed', `Workflow ${workflowId} changed while triggering`);
      }
      await repos.jobs.enqueue(id);
      log.info(
        { workflow_id: workflowId, run_id: id, trace_id: trace, trigger_type: triggerType },
        'run queued',
      );
      return ok({ runId: id });
    });

  /**
   * A publish or edit between our read and the insert makes `changed`; one fresh read settles
   * it, since the next attempt reads the new definition (D-094).
   */
  const trigger = async (...args: Parameters<typeof attempt>): Promise<Result<QueuedRun>> => {
    const first = await attempt(...args);
    if (first.ok || first.error.code !== 'workflow_changed') return first;
    return attempt(...args);
  };

  return {
    manual: (workflowId, input, log) => trigger(workflowId, 'manual', input, () => null, log),
    webhook: (workflowId, secret, body, log) =>
      trigger(workflowId, 'webhook', body, (wf) => checkWebhook(wf, workflowId, secret), log),
  };
}
