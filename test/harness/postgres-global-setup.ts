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

interface SharedServer {
  readonly adminUrl: string;
  readonly container: StartedPostgreSqlContainer | undefined;
  users: number;
}

// Every project's global setup runs in the one Vitest main process, possibly from separate
// module instances, so the shared server hangs off globalThis rather than a module variable.
declare global {
  var relayTestPostgres: Promise<SharedServer> | undefined;
}

async function startServer(): Promise<SharedServer> {
  let container: StartedPostgreSqlContainer | undefined;
  let adminUrl = process.env['TEST_DATABASE_URL'];
  if (adminUrl === undefined || adminUrl === '') {
    container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg16').start();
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
  return { adminUrl, container, users: 0 };
}

// One Postgres for the whole run, migrated once into a template that each test file clones
// (SAD 13, test data rules, D-298). Projects share it: test files already share it within a
// project and never share rows, so one server per project only cost memory. It stops when the
// last project tears down. TEST_DATABASE_URL points at a server we don't own, like a CI
// service container; it must be a superuser that may create databases.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const pending = globalThis.relayTestPostgres ?? startServer();
  globalThis.relayTestPostgres = pending;
  let server: SharedServer;
  try {
    server = await pending;
  } catch (err) {
    // A failed start isn't cached, so the next project tries again.
    if (globalThis.relayTestPostgres === pending) globalThis.relayTestPostgres = undefined;
    throw err;
  }
  server.users += 1;
  project.provide('relayPgAdminUrl', server.adminUrl);
  return async () => {
    server.users -= 1;
    if (server.users > 0) return;
    if (globalThis.relayTestPostgres === pending) globalThis.relayTestPostgres = undefined;
    await server.container?.stop();
  };
}
