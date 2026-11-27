import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { createJobRepository, type JobRepository } from './job-repository.js';
import { createWorkflowRepository, type WorkflowRepository } from './workflow-repository.js';

/** The repositories one transaction can use; each is built on that transaction. */
export interface Repositories {
  readonly jobs: JobRepository;
  readonly workflows: WorkflowRepository;
}

export function createRepositories(executor: Kysely<Database>): Repositories {
  return {
    jobs: createJobRepository(executor),
    workflows: createWorkflowRepository(executor),
  };
}
