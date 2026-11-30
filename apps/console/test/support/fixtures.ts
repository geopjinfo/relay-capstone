import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  WorkflowDefinition,
  type Run,
  type RunSummary,
  type Step,
  type Workflow,
  type WorkflowSummary,
} from '@relay/contract';

// Under jsdom import.meta.url isn't a file URL, so find the repo from the working directory.
function seedPath(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, 'pack', 'data', 'seed_workflows.json');
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) throw new Error('pack/data/seed_workflows.json not found');
  }
}

// Tests may run the contract's schemas; only console src is limited to its types.
function readSeeds(): WorkflowDefinition[] {
  const raw: unknown = JSON.parse(readFileSync(seedPath(), 'utf8'));
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('workflows' in raw) ||
    !Array.isArray(raw.workflows)
  ) {
    throw new Error('seed_workflows.json has no workflows array');
  }
  return raw.workflows.map((w: unknown) => WorkflowDefinition.parse(w));
}

/** The raw seeds, secrets included, so tests can check the page never shows one (REQ-039). */
export const SEEDS = readSeeds();

export const SEED_SECRETS = SEEDS.flatMap((s) =>
  s.trigger.secret === undefined ? [] : [s.trigger.secret],
);

const T = '2026-11-27T10:00:00.000Z';

/** A seed as the api answers it: published, secret redacted (REQ-045). */
export function workflowFor(id: string): Workflow {
  const seed = SEEDS.find((s) => s.id === id);
  if (!seed) throw new Error(`no seed ${id}`);
  const { secret, ...trigger } = seed.trigger;
  return {
    id: seed.id,
    name: seed.name,
    description: seed.description ?? null,
    status: 'published',
    trigger_type: seed.trigger.type,
    created_at: T,
    updated_at: T,
    published_at: T,
    definition: {
      ...seed,
      trigger: secret === undefined ? trigger : { ...trigger, secret: '[Redacted]' },
    },
  };
}

export function summaryFor(id: string): WorkflowSummary {
  const w = workflowFor(id);
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    status: w.status,
    trigger_type: w.trigger_type,
    created_at: w.created_at,
    updated_at: w.updated_at,
    published_at: w.published_at,
  };
}

const RUN_T = '2026-11-27T10:00:00.000Z';

export function stepOf(
  overrides: Partial<Step> & Pick<Step, 'step_seq' | 'node_id' | 'type'>,
): Step {
  return {
    status: 'succeeded',
    attempt: 1,
    input: {},
    output: {},
    error: null,
    attempts: [],
    tokens: null,
    idempotency_key: null,
    approval_id: null,
    next_attempt_at: null,
    resume_at: null,
    started_at: RUN_T,
    finished_at: RUN_T,
    duration_ms: 12,
    ...overrides,
  };
}

/** A run as `GET /runs/{id}` answers it, on the given seed's redacted snapshot. */
export function runOf(workflowId: string, overrides: Partial<Run> = {}): Run {
  return {
    run_id: 'run_1',
    workflow_id: workflowId,
    workflow_name: workflowFor(workflowId).name,
    status: 'running',
    trigger_type: 'webhook',
    input: {},
    error: null,
    current_node_id: null,
    steps_executed: 0,
    max_steps: workflowFor(workflowId).definition.limits.max_steps,
    ai_tokens_used: 0,
    cancel_requested_at: null,
    created_at: RUN_T,
    started_at: RUN_T,
    finished_at: null,
    duration_ms: null,
    definition: workflowFor(workflowId).definition,
    steps: [],
    ...overrides,
  };
}

export function summaryOf(run: Run): RunSummary {
  return {
    run_id: run.run_id,
    workflow_id: run.workflow_id,
    workflow_name: run.workflow_name,
    status: run.status,
    trigger_type: run.trigger_type,
    error: run.error,
    created_at: run.created_at,
    started_at: run.started_at,
    finished_at: run.finished_at,
    duration_ms: run.duration_ms,
  };
}
