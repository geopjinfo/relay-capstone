import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const IMPORT_RULE = '@typescript-eslint/no-restricted-imports';
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// The audit's count when the rows landed (D-1310). Lower it as entries go; never raise it.
const BASELINE_CEILING = 0;

interface BaselineEntry {
  readonly file: string;
  readonly layer: string;
  readonly fix: string;
  readonly messages: readonly string[];
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null;

function toEntry(raw: unknown): BaselineEntry {
  if (!isRecord(raw)) throw new Error('baseline entry is not an object');
  const { file, layer, fix, waive } = raw;
  if (typeof file !== 'string' || typeof layer !== 'string' || typeof fix !== 'string')
    throw new Error('baseline entry needs file, layer and fix');
  if (!Array.isArray(waive) || waive.length === 0) throw new Error(`${file}: waive names no row`);
  const messages = waive.map((w: unknown) => {
    if (!isRecord(w) || typeof w.message !== 'string') throw new Error(`${file}: bad waive`);
    return w.message;
  });
  return { file, layer, fix, messages };
}

let eslint: ESLint;
let baseline: readonly BaselineEntry[];
beforeAll(async () => {
  // Probe paths don't exist on disk, so type-aware rules are off; the import rows don't need types.
  eslint = new ESLint({ overrideConfig: tseslint.configs.disableTypeChecked });
  const configUrl = new URL('../../../eslint.config.js', import.meta.url).href;
  const mod: unknown = await import(configUrl);
  if (!isRecord(mod) || !Array.isArray(mod.LAYER_BASELINE))
    throw new Error('eslint.config.js exports no LAYER_BASELINE');
  baseline = mod.LAYER_BASELINE.map(toEntry);
});

async function importErrors(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  if (!result) throw new Error(`no lint result for ${filePath}`);
  expect(result.messages.filter((m) => m.fatal === true)).toEqual([]);
  return result.messages
    .filter((m) => m.severity === 2 && m.ruleId === IMPORT_RULE)
    .map((m) => m.message);
}

describe('layer rows (CODING_STANDARDS §1, §4)', () => {
  it.each([
    ['apps/api/src/lib/x.ts', "import { ERROR_STATUS } from '../controllers/error-map.js';"],
    ['apps/api/src/lib/x.ts', "import type { ServiceFailure } from '../services/result.js';"],
    ['apps/api/src/lib/x.ts', "import { exchange } from '@relay/clients';"],
    ['apps/api/src/lib/x.ts', "import * as clients from '@relay/clients';"],
    ['apps/api/src/lib/x.ts', "import { isDatabaseFailure } from '@relay/db';"],
    ['apps/api/src/lib/x.ts', "import Fastify from 'fastify';"],
    ['apps/api/src/services/x.ts', "import { errorBody } from '../controllers/http-result.js';"],
    ['apps/api/src/services/x.ts', "import type { RouteRegistrar } from '../routes/x.js';"],
    [
      'apps/worker/src/services/x.ts',
      "import type { RunHandler } from '../runner/run-handler.js';",
    ],
    ['apps/api/src/controllers/x.ts', "import { sendResult } from '../routes/send-result.js';"],
    [
      'apps/prism-lite/src/controllers/x.ts',
      "import { x } from '../repositories/key-repository.js';",
    ],
    [
      'apps/prism-lite/src/repositories/x.ts',
      "import type { KeyStore } from '../services/ports.js';",
    ],
    ['apps/trustdesk/src/repositories/x.ts', "import { reply } from '../controllers/reply.js';"],
    ['apps/prism-lite/src/clients/x.ts', "import type { Upstream } from '../services/ports.js';"],
    ['apps/trustdesk/src/data/x.ts', "import type { Desk } from '../services/ports.js';"],
    ['apps/prism-lite/src/domain/x.ts', "import type { Clock } from '../services/ports.js';"],
    ['apps/trustdesk/src/domain/x.ts', "import { x } from '../controllers/reply.js';"],
    [
      'apps/mcp-server/src/controllers/x.ts',
      "import { createRelayApi } from '../clients/relay-api.js';",
    ],
    [
      'apps/mcp-server/src/services/x.ts',
      "import { createRelayMcpServer } from '../controllers/relay-tools.js';",
    ],
    [
      'apps/mcp-server/src/clients/x.ts',
      "import type { ToolOutcome } from '../services/relay-tools-service.js';",
    ],
    [
      'apps/api/src/services/x.ts',
      "import { createGatewayAdmin } from '../adapters/gateway-admin-client.js';",
    ],
    [
      'apps/api/src/routes/x.ts',
      "import { createMemoryCache } from '../adapters/memory-cache.js';",
    ],
    [
      'apps/api/src/controllers/x.ts',
      "import { runEventCodec } from '../adapters/run-event-codec.js';",
    ],
    ['apps/api/src/lib/x.ts', "import { exchange, RouteInput } from '@relay/clients';"],
    [
      'apps/api/src/lib/x.ts',
      "export { createGatewayAdmin } from '../adapters/gateway-admin-client.js';",
    ],
  ])('REQ-650: %s rejects %s', async (file, code) => {
    expect(await importErrors(file, code)).not.toEqual([]);
  });

  it.each([
    ['apps/api/src/lib/x.ts', "import { RUN_STATUSES } from '@relay/contract';"],
    ['apps/api/src/lib/x.ts', "import { assertNever } from '@relay/engine';"],
    ['apps/api/src/lib/x.ts', "import type { StoredTotp } from '@relay/db';"],
    ['apps/api/src/lib/x.ts', "import type { FastifyRequest } from 'fastify';"],
    ['apps/api/src/lib/x.ts', "import { sign, signingKey, totpAad } from '@relay/clients';"],
    ['apps/api/src/lib/x.ts', "import type { KekSealer } from '@relay/clients';"],
    ['apps/api/src/lib/x.ts', "export { RouteInput, ProviderKeyList } from '@relay/clients';"],
    [
      'apps/api/src/services/x.ts',
      "import type { GatewayAdmin } from '../adapters/gateway-admin-client.js';",
    ],
    ['apps/api/src/services/x.ts', "import { RouteInput } from '../lib/gateway-schemas.js';"],
    ['apps/api/src/lib/x.ts', "import { redact } from './redact.js';"],
    ['apps/api/src/services/x.ts', "import { redact } from '../lib/redact.js';"],
    [
      'apps/api/src/controllers/x.ts',
      "import type { RunService } from '../services/run-service.js';",
    ],
    [
      'apps/prism-lite/src/repositories/x.ts',
      "import { PackDataError } from '../domain/errors.js';",
    ],
    ['apps/prism-lite/src/clients/x.ts', "import type { Pricing } from '../domain/prices.js';"],
    ['apps/trustdesk/src/services/x.ts', "import { mask } from '../domain/pii.js';"],
    [
      'apps/mcp-server/src/services/x.ts',
      "import type { RelayApi } from '../clients/relay-api.js';",
    ],
    [
      'apps/mcp-server/src/controllers/x.ts',
      "import type { RelayToolsService } from '../services/relay-tools-service.js';",
    ],
    [
      'apps/trustdesk/src/main.ts',
      "import { createDeskRepository } from './repositories/desk.js';",
    ],
    [
      'apps/api/src/routes/x.ts',
      "import type { GatewayAdmin } from '../adapters/gateway-admin-client.js';",
    ],
  ])('REQ-650: %s allows %s', async (file, code) => {
    expect(await importErrors(file, code)).toEqual([]);
  });
});

describe('console data row (D-1315)', () => {
  it.each([
    ['apps/console/src/routes/x-page.tsx', "import { useApi } from '../api/api-context.js';"],
    ['apps/console/src/routes/x-page.tsx', "import { listRuns } from '../api/endpoints.js';"],
    ['apps/console/src/routes/desk/x.tsx', "import { getRun } from '../../api/endpoints.js';"],
    ['apps/console/src/components/x.tsx', "import { getRerunPreview } from '../api/endpoints.js';"],
    ['apps/console/src/builder/x.tsx', "import { updateWorkflow } from '../api/endpoints.js';"],
    ['apps/console/src/simulator/x.tsx', "import { simulate } from '../api/endpoints.js';"],
    ['apps/console/src/builder/use-x.ts', "import { animate } from 'motion/mini';"],
    ['apps/console/src/hooks/use-x.ts', "import { motion } from 'motion/react';"],
    ['apps/console/src/motion/use-x.ts', "import { x } from '@relay/engine';"],
  ])('REQ-650: %s rejects %s', async (file, code) => {
    expect(await importErrors(file, code)).not.toEqual([]);
  });

  it.each([
    ['apps/console/src/routes/x-page.tsx', "import { ApiError } from '../api/api-fetch.js';"],
    [
      'apps/console/src/routes/x-page.tsx',
      "import type { AuditQuery } from '../api/endpoints.js';",
    ],
    ['apps/console/src/routes/x-page.tsx', "import { useRuns } from '../hooks/use-runs.js';"],
    ['apps/console/src/components/x.tsx', "import { useCatalog } from '../hooks/use-catalog.js';"],
    ['apps/console/src/hooks/use-x.ts', "import { listRuns } from '../api/endpoints.js';"],
    ['apps/console/src/builder/use-x.ts', "import { getSample } from '../api/endpoints.js';"],
    ['apps/console/src/simulator/use-x.ts', "import { useApi } from '../api/api-context.js';"],
    ['apps/console/src/app/shell.tsx', "import { probeSession } from '../api/session-probe.js';"],
    ['apps/console/src/main.tsx', "import { createApiClient } from './api/api-fetch.js';"],
    ['apps/console/src/api/x.ts', "import { apiFetch } from './api-fetch.js';"],
    ['apps/console/src/builder/x.tsx', "import { motion } from 'motion/react';"],
    ['apps/console/src/builder/use-x.ts', "import { motion } from 'motion/react';"],
  ])('REQ-650: %s allows %s', async (file, code) => {
    expect(await importErrors(file, code)).toEqual([]);
  });
});

describe('console contract entry points (D-1316)', () => {
  it.each([
    ['apps/console/src/routes/x.tsx', "import { RUN_STATUSES } from '@relay/contract';"],
    ['apps/console/src/routes/x.tsx', "import { x } from '@relay/contract/runs';"],
    ['apps/console/src/routes/x.tsx', "import { x } from '@relay/contract/settings/extra';"],
    ['apps/console/src/routes/x.tsx', "import { x } from '@relay/contract/src/settings.js';"],
    ['apps/console/src/routes/x.tsx', "import { x } from '@relay/engine/settings';"],
    ['apps/api/src/services/x.ts', "import { x } from '@relay/contract/settings-unknown';"],
  ])('REQ-650: %s rejects %s', async (file, code) => {
    expect(await importErrors(file, code)).not.toEqual([]);
  });

  it.each([
    ['apps/console/src/routes/x.tsx', "import type { Run } from '@relay/contract';"],
    ['apps/console/src/api/x.ts', "import { RetentionSettings } from '@relay/contract/retention';"],
    [
      'apps/console/src/hooks/use-x.ts',
      "import { FlagsResponse } from '@relay/contract/feature-flags';",
    ],
    [
      'apps/console/src/routes/x.tsx',
      "import { RUNTIME_SETTINGS } from '@relay/contract/settings';",
    ],
    [
      'apps/console/src/builder/x.tsx',
      "import { stepIdempotency } from '@relay/contract/idempotency';",
    ],
    ['apps/console/src/routes/x.tsx', "import * as z from '@relay/contract/browser-zod';"],
    // REQ-481: plain TypeScript, like the idempotency badge.
    [
      'apps/console/src/builder/x.tsx',
      "import { addCheckFirst } from '@relay/contract/check-before-send';",
    ],
  ])('REQ-650: %s allows %s', async (file, code) => {
    expect(await importErrors(file, code)).toEqual([]);
  });
});

describe('layer baseline (D-1310)', () => {
  it('REQ-650: the baseline only shrinks', () => {
    expect(baseline.length).toBeLessThanOrEqual(BASELINE_CEILING);
    expect(new Set(baseline.map((e) => e.file)).size).toBe(baseline.length);
  });

  it('REQ-650: every baseline file exists and names its audit finding', () => {
    for (const entry of baseline) {
      expect(existsSync(join(ROOT, entry.file)), entry.file).toBe(true);
      expect(entry.fix, entry.file).toMatch(/^[A-F]\d+$/);
      expect(entry.file, entry.file).toContain(`/src/${entry.layer}/`);
    }
  });

  // Linting the file's own text at a sibling path drops the waiver. Once a fix lands the
  // probe is clean, and this fails until the entry is removed. Each entry is a typed lint, and
  // the list can pass 5 s on a runner busy with coverage.
  it('REQ-650: every baseline entry still needs its waiver', async () => {
    for (const entry of baseline) {
      const code = readFileSync(join(ROOT, entry.file), 'utf8');
      const probe = join(dirname(entry.file), `baseline-probe-${basename(entry.file)}`);
      const errors = await importErrors(probe, code);
      for (const waived of entry.messages) {
        expect(
          errors.some((m) => m.includes(waived)),
          `${entry.file} no longer breaks "${waived}"; drop that row from its LAYER_BASELINE entry`,
        ).toBe(true);
      }
    }
  }, 60_000);

  // At the real path, where the baseline block applies: the rows it doesn't waive still hold.
  it.each([
    ['apps/prism-lite/src/repositories/key-repository.ts', "import { x } from '@relay/engine';"],
    ['apps/prism-lite/src/repositories/key-repository.ts', "import Fastify from 'fastify';"],
    ['apps/prism-lite/src/domain/errors.ts', "import { x } from '../repositories/key.js';"],
    ['apps/api/src/lib/totp-vault.ts', "import { x } from '../services/run-service.js';"],
    ['apps/api/src/lib/gateway-admin-client.ts', "import { x } from '../services/run-service.js';"],
    ['apps/console/src/routes/audit-page.tsx', "import { x } from '@relay/engine';"],
    ['apps/console/src/builder/publish-dialog.tsx', "import { animate } from 'motion/mini';"],
  ])('REQ-650: baselined %s still rejects %s', async (file, code) => {
    expect(await importErrors(file, code)).not.toEqual([]);
  });
});
