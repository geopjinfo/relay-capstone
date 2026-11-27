import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { createApprovalRepository, type ApprovalRepository } from './approval-repository.js';
import { createJobRepository, type JobRepository } from './job-repository.js';
import { createRunRepository, type RunRepository } from './run-repository.js';
import { createStepRepository, type StepRepository } from './step-repository.js';
import { createWorkflowRepository, type WorkflowRepository } from './workflow-repository.js';

/** The repositories one transaction can use; each is built on that transaction. */
export interface Repositories {
  readonly approvals: ApprovalRepository;
  readonly jobs: JobRepository;
  readonly runs: RunRepository;
  readonly steps: StepRepository;
  readonly workflows: WorkflowRepository;
}

export function createRepositories(executor: Kysely<Database>): Repositories {
  return {
    approvals: createApprovalRepository(executor),
    jobs: createJobRepository(executor),
    runs: createRunRepository(executor),
    steps: createStepRepository(executor),
    workflows: createWorkflowRepository(executor),
  };
}
