import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrate } from '@relay/db';
import { TEMPLATE_DATABASE, withDatabase } from './database-url.js';

declare module 'vitest' {
  export interface ProvidedContext {
    relayPgAdminUrl: string;
  }
}

// One Postgres per test project, migrated once into a template that each test file clones
// (SAD 13, test data rules). TEST_DATABASE_URL points at a server we don't own, like a CI
// service container; it must be a superuser that may create databases.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let container: StartedPostgreSqlContainer | undefined;
  let adminUrl = process.env['TEST_DATABASE_URL'];
  if (adminUrl === undefined || adminUrl === '') {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const template = admin.escapeIdentifier(TEMPLATE_DATABASE);
    await admin.query(`DROP DATABASE IF EXISTS ${template} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${template}`);
  } finally {
    await admin.end();
  }
  await migrate({ databaseUrl: withDatabase(adminUrl, TEMPLATE_DATABASE) });

  project.provide('relayPgAdminUrl', adminUrl);
  return async () => {
    await container?.stop();
  };
}
