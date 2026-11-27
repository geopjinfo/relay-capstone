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
  ])('%s rejects %s', async (file, code) => {
    expect(await ruleIds(file, code)).toContain(IMPORT_RULE);
  });

  it.each([
    ['apps/api/src/services/x.ts', "import type { Repositories } from '@relay/db';"],
    ['apps/api/src/controllers/x.ts', "import type { FastifyReply } from 'fastify';"],
    ['apps/console/src/x.ts', "import type { RunStatus } from '@relay/contract';"],
    ['apps/api/src/main.ts', "import { createRepositories } from '@relay/db';"],
    ['apps/api/src/routes/x.ts', "import { RUN_STATUSES } from '@relay/contract';"],
    ['packages/clients/src/x.ts', "import { request } from 'undici';"],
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
