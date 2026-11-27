import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WorkflowDefinition, type Workflow, type WorkflowSummary } from '@relay/contract';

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
