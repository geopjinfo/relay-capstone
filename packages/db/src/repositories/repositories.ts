import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { createJobRepository, type JobRepository } from './job-repository.js';

/** The repositories one transaction can use; each is built on that transaction. */
export interface Repositories {
  readonly jobs: JobRepository;
}

export function createRepositories(executor: Kysely<Database>): Repositories {
  return { jobs: createJobRepository(executor) };
}
