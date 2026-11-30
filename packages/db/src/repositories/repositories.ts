import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { createApprovalRepository, type ApprovalRepository } from './approval-repository.js';
import { createJobRepository, type JobRepository } from './job-repository.js';
import { createRunRepository, type RunRepository } from './run-repository.js';
import { createStatsRepository, type StatsRepository } from './stats-repository.js';
import { createStepRepository, type StepRepository } from './step-repository.js';
import type { WorkspaceScope } from './tenancy.js';
import { createWorkflowRepository, type WorkflowRepository } from './workflow-repository.js';

/** The repositories one transaction can use; each is built on that transaction. */
export interface Repositories {
  readonly approvals: ApprovalRepository;
  readonly jobs: JobRepository;
  readonly runs: RunRepository;
  readonly stats: StatsRepository;
  readonly steps: StepRepository;
  readonly workflows: WorkflowRepository;
}

/**
 * The api passes its workspace scope (REQ-210); the worker and the seeder pass none, since the
 * worker drains every workspace's queue and seeds belong to the default workspace.
 */
export function createRepositories(
  executor: Kysely<Database>,
  scope?: WorkspaceScope,
): Repositories {
  return {
    approvals: createApprovalRepository(executor, scope),
    jobs: createJobRepository(executor),
    runs: createRunRepository(executor, scope),
    stats: createStatsRepository(executor, scope),
    steps: createStepRepository(executor),
    workflows: createWorkflowRepository(executor, scope),
  };
}
