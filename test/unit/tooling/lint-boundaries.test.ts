import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const IMPORT_RULE = '@typescript-eslint/no-restricted-imports';
const SYNTAX_RULE = 'no-restricted-syntax';

let eslint: ESLint;
beforeAll(() => {
  // The probe paths don't exist on disk, so type-aware rules are off; the boundary rules don't need types.
  eslint = new ESLint({ overrideConfig: tseslint.configs.disableTypeChecked });
});

async function ruleIds(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  if (!result) throw new Error(`no lint result for ${filePath}`);
  expect(result.messages.filter((m) => m.fatal === true)).toEqual([]);
  // Probes are one-liners, so unrelated rules (unused imports) are left out.
  return result.messages
    .filter((m) => m.severity === 2)
    .map((m) => m.ruleId ?? '')
    .filter((id) => id === IMPORT_RULE || id === SYNTAX_RULE);
}

// CODING_STANDARDS §4: one row of the dependency table per case.
describe('import boundaries', () => {
  it.each([
    ['packages/engine/src/x.ts', '../../db/src/adapters/event-bus.js'],
    ['apps/trustdesk/src/services/domain/nested/x.ts', '../../../repositories/desk.js'],
    ['apps/api/src/routes/domain/x.ts', '../../services/workflow-service.js'],
    ['apps/console/src/motion/domain/x.ts', '../../adapters/cache.js'],
    ['apps/api/src/routes/compile-domain/domain/x.ts', '../../../adapters/cache.js'],
    ['packages/db/src/datasource/x.ts', '../index.js'],
    ['packages/db/src/datasource/nested/x.ts', '../../index.js'],
    ['packages/db/src/datasource/x.ts', '@relay/db'],
  ])('REQ-586a: %s rejects the import %s', async (file, specifier) => {
    expect(await ruleIds(file, `import '${specifier}';`)).toContain(IMPORT_RULE);
  });

  it('REQ-586: engine and domain use ports while composition imports Postgres adapters', async () => {
    const adapter = "import { createPostgresEventBus } from '@relay/db';";
    expect(await ruleIds('packages/engine/src/x.ts', adapter)).toContain(IMPORT_RULE);
    expect(
      await ruleIds(
        'packages/engine/src/x.ts',
        "import { createPostgresEventBus } from '../../db/src/adapters/event-bus.js';",
      ),
    ).toContain(IMPORT_RULE);
    expect(await ruleIds('apps/api/src/domain/x.ts', adapter)).toContain(IMPORT_RULE);
    expect(await ruleIds('apps/api/src/services/x.ts', adapter)).toContain(IMPORT_RULE);
    expect(
      await ruleIds(
        'apps/trustdesk/src/services/domain/desk.ts',
        "import { createDeskRepository } from '../../repositories/desk-repository.js';",
      ),
    ).toContain(IMPORT_RULE);
    expect(await ruleIds('apps/api/src/wiring.ts', adapter)).toEqual([]);
    const port = "import type { EventBus, RateLimiter } from '@relay/platform';";
    expect(await ruleIds('packages/engine/src/x.ts', port)).toEqual([]);
    expect(await ruleIds('apps/api/src/domain/x.ts', port)).toEqual([]);
  });

  it.each([
    ['apps/prism-lite/src/domain/prices.ts', '../clients/upstream-client.js'],
    ['apps/trustdesk/src/domain/desk.ts', '../repositories/desk-repository.js'],
    ['apps/trustdesk/src/domain/dataset.ts', '../data/dataset-files.js'],
    ['packages/db/src/domain/nested/x.ts', '../../datasource/pool.js'],
    ['packages/db/src/domain/x.ts', '../adapters/event-bus.js'],
  ])('REQ-586: %s cannot import the local adapter %s', async (file, adapter) => {
    expect(await ruleIds(file, `import '${adapter}';`)).toContain(IMPORT_RULE);
  });

  it('REQ-586: composition can supply a local adapter and domain files can use local domain helpers', async () => {
    expect(
      await ruleIds('apps/prism-lite/src/main.ts', "import './clients/upstream-client.js';"),
    ).toEqual([]);
    expect(await ruleIds('apps/prism-lite/src/domain/prices.ts', "import './aliases.js';")).toEqual(
      [],
    );
  });

  it('REQ-586: the event bus can use repositories while the data source cannot', async () => {
    const repository =
      "import { createRunEventRepository } from '../repositories/run-event-repository.js';";
    expect(await ruleIds('packages/db/src/datasource/x.ts', repository)).toContain(IMPORT_RULE);
    expect(await ruleIds('packages/db/src/adapters/event-bus.ts', repository)).toEqual([]);
  });

  it('REQ-586: data sources reject database barrel imports for adapters and repositories', async () => {
    expect(
      await ruleIds(
        'packages/db/src/datasource/x.ts',
        "import { createRunEventRepository } from '../index.js';",
      ),
    ).toContain(IMPORT_RULE);
    expect(
      await ruleIds(
        'packages/db/src/datasource/x.ts',
        "import { createPostgresEventBus } from '@relay/db';",
      ),
    ).toContain(IMPORT_RULE);
  });

  it('REQ-333: each sandbox import probe has a requirement title', ({ task }) => {
    const probes = task.suite?.tasks.filter((probe) =>
      probe.name.includes('packages/sandbox/src/x.ts'),
    );
    expect(probes).toHaveLength(5);
    expect(probes?.every((probe) => probe.name.startsWith('REQ-333: '))).toBe(true);
  });

  it.each([
    ['packages/engine/src/x.ts', "import pg from 'pg';"],
    ['packages/engine/src/x.ts', "import { readFileSync } from 'node:fs';"],
    ['packages/engine/src/x.ts', "import { request } from 'undici';"],
    ['packages/engine/src/x.ts', "import { createRepositories } from '@relay/db';"],
    ['packages/engine/src/x.ts', "import { fetchJson } from '@relay/clients';"],
    ['packages/db/src/x.ts', "import { fetchJson } from '@relay/clients';"],
    ['packages/clients/src/x.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/api/src/routes/x.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/api/src/routes/x.ts', "import { runService } from '../services/run-service.js';"],
    ['apps/api/src/controllers/x.ts', "import Fastify from 'fastify';"],
    ['apps/api/src/services/x.ts', "import { Kysely } from 'kysely';"],
    ['apps/api/src/services/x.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/worker/src/services/x.ts', "import { compile } from '@relay/nl-compiler';"],
    ['apps/console/src/x.ts', "import { assertNever } from '@relay/engine';"],
    ['apps/console/src/x.ts', "import { RUN_STATUSES } from '@relay/contract';"],
    ['apps/console/src/x.ts', "import { join } from 'node:path';"],
    ['apps/api/src/x.ts', "import { x } from '@relay/engine/src/assert-never.js';"],
    ['apps/api/src/x.ts', "import { x } from '../../../packages/db/src/index.js';"],
    // A worker file is still in its layer: the worker row adds to the layer rows.
    ['apps/worker/src/services/x.ts', "import pg from 'pg';"],
    ['apps/worker/src/services/x.ts', "import { request } from 'undici';"],
    ['apps/worker/src/services/x.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/worker/src/routes/x.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/worker/src/controllers/x.ts', "import Fastify from 'fastify';"],
    ['apps/worker/src/runner/x.ts', "import { createRepositories } from '@relay/db';"],
    // Types too: the runner has no use for repository shapes.
    ['apps/worker/src/runner/x.ts', "import type { StepRepository } from '@relay/db';"],
    // The layer block still carries the base and worker-row bans.
    ['apps/worker/src/runner/x.ts', "import { compile } from '@relay/nl-compiler';"],
    ['apps/worker/src/runner/x.ts', "import { composeWorker } from '../compose.js';"],
    ['apps/worker/src/runner/x.ts', "import { HttpSideEffectClient } from '@relay/clients';"],
    ['apps/worker/src/runner/x.ts', "import pg from 'pg';"],
    [
      'apps/worker/src/runner/x.ts',
      "import { createLeaseService } from '../services/lease-service.js';",
    ],
    ['apps/api/src/controllers/x.ts', "import { assertNever } from '@relay/engine';"],
    ['apps/api/src/controllers/x.ts', "import { RUN_STATUSES } from '@relay/contract';"],
    ['apps/api/src/routes/x.ts', "import { compile } from '@relay/nl-compiler';"],
    ['apps/api/src/services/x.ts', "import { compile } from '@relay/nl-compiler';"],
    ['packages/nl-compiler/src/x.ts', "import { createRepositories } from '@relay/db';"],
    // REQ-493: the importer parses text it is handed; the api fetches specs through the guard.
    ['packages/openapi-import/src/x.ts', "import { request } from 'undici';"],
    ['packages/openapi-import/src/x.ts', "import { readFileSync } from 'node:fs';"],
    ['packages/openapi-import/src/x.ts', "import { fetchJson } from '@relay/clients';"],
    ['apps/prism-lite/src/x.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/prism-lite/src/x.ts', "import { assertNever } from '@relay/engine';"],
    ['apps/mcp-server/src/controllers/x.ts', "import { assertNever } from '@relay/engine';"],
    ['apps/mcp-server/src/controllers/x.ts', "import Fastify from 'fastify';"],
    ['packages/engine/src/x.ts', "import { connect } from 'node:tls';"],
    ['packages/engine/src/x.ts', "import { Worker } from 'node:worker_threads';"],
    ['packages/engine/src/x.ts', "import { env } from 'node:process';"],
    ['apps/console/src/x.ts', "import { inspect } from 'util';"],
    ['apps/console/src/x.ts', "import { EventEmitter } from 'events';"],
    ['apps/worker/src/main.ts', "import { compile } from '@relay/nl-compiler';"],
    ['apps/mcp-server/src/main.ts', "import { createRepositories } from '@relay/db';"],
  ])('%s rejects %s', async (file, code) => {
    expect(await ruleIds(file, code)).toContain(IMPORT_RULE);
  });

  it.each([
    ['packages/sandbox/src/x.ts', "import { createRepositories } from '@relay/db';"],
    ['packages/sandbox/src/x.ts', "import { fetchJson } from '@relay/clients';"],
    ['packages/sandbox/src/x.ts', "import { request } from 'undici';"],
    ['packages/sandbox/src/x.ts', "import { connect } from 'node:net';"],
    ['packages/sandbox/src/x.ts', "import { readFileSync } from 'node:fs';"],
  ])('REQ-333: %s rejects %s', async (file, code) => {
    expect(await ruleIds(file, code)).toContain(IMPORT_RULE);
  });

  it.each([
    ['apps/api/src/services/x.ts', "import type { Repositories } from '@relay/db';"],
    ['apps/api/src/controllers/x.ts', "import type { FastifyReply } from 'fastify';"],
    ['apps/console/src/x.ts', "import type { RunStatus } from '@relay/contract';"],
    ['apps/api/src/main.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/api/src/routes/x.ts', "import { RUN_STATUSES } from '@relay/contract';"],
    ['packages/clients/src/x.ts', "import { request } from 'undici';"],
    ['apps/api/src/controllers/x.ts', "import type { RunStatus } from '@relay/contract';"],
    ['apps/api/src/routes/compile-routes.ts', "import { compile } from '@relay/nl-compiler';"],
    ['apps/api/src/main.ts', "import { compile } from '@relay/nl-compiler';"],
    ['packages/engine/src/x.ts', "import { createHash } from 'node:crypto';"],
    [
      'apps/worker/src/runner/x.ts',
      "import type { LeaseService } from '../services/lease-service.js';",
    ],
    ['apps/worker/src/runner/x.ts', "import { LeaseLostError } from '@relay/engine';"],
    ['packages/openapi-import/src/x.ts', "import { parseAllDocuments } from 'yaml';"],
    ['packages/openapi-import/src/x.ts', "import { createAjv } from '@relay/engine';"],
  ])('%s allows %s', async (file, code) => {
    expect(await ruleIds(file, code)).toEqual([]);
  });
});

describe('restricted syntax under src', () => {
  it('rejects process.env outside config.ts', async () => {
    expect(await ruleIds('apps/api/src/app.ts', 'export const p = process.env.PORT;')).toContain(
      SYNTAX_RULE,
    );
  });

  it.each([
    'export const { env } = process;',
    "export const p = process['env'];",
    "export const m = import('node:fs');",
  ])('rejects %s in the engine', async (code) => {
    expect(await ruleIds('packages/engine/src/x.ts', code)).toContain(SYNTAX_RULE);
  });

  it.each([
    ['apps/api/src/main.ts', 'export const { argv } = process;'],
    ['apps/console/src/app/routes.ts', "export const page = () => import('./page.js');"],
  ])('%s allows %s', async (file, code) => {
    expect(await ruleIds(file, code)).toEqual([]);
  });

  it('rejects process.env in a package config.ts', async () => {
    const code = 'export const p = process.env.PORT;';
    expect(await ruleIds('packages/engine/src/config.ts', code)).toContain(SYNTAX_RULE);
  });

  it('rejects dangerouslySetInnerHTML passed to createElement', async () => {
    const code =
      "import { createElement } from 'react';\nexport const X = (s: string) => createElement('div', { dangerouslySetInnerHTML: { __html: s } });";
    expect(await ruleIds('apps/console/src/x.ts', code)).toContain(SYNTAX_RULE);
  });

  it('allows process.env in config.ts', async () => {
    expect(await ruleIds('apps/api/src/config.ts', 'export const p = process.env.PORT;')).toEqual(
      [],
    );
  });

  it('REQ-040: rejects dangerouslySetInnerHTML in the console', async () => {
    const code = 'export const X = (s: string) => <div dangerouslySetInnerHTML={{ __html: s }} />;';
    expect(await ruleIds('apps/console/src/x.tsx', code)).toContain(SYNTAX_RULE);
  });

  it('still bans sql.raw in config.ts', async () => {
    const code = "declare const sql: { raw(t: string): unknown };\nexport const q = sql.raw('1');";
    expect(await ruleIds('apps/api/src/config.ts', code)).toContain(SYNTAX_RULE);
  });
});
