import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const DIRS = [
  'apps/api/src',
  'apps/worker/src',
  'packages/engine/src',
  'packages/db/src',
  'packages/contract/src',
  'packages/clients/src',
];
// Helpers the backend audit found copied (D-2621); add a name here when a later audit does.
const SINGLE_SOURCE = [
  'sessionWorkspace',
  'authorOf',
  'actorName',
  'isJsonObject',
  'canonicalJson',
  'INTERNAL_ERROR_MESSAGE',
];
// Folded into a shared helper; defined nowhere in the scanned dirs except where ALLOWED_ELSEWHERE says (D-2622).
const REMOVED = ['authorOf', 'isRecord', 'isPlainObject', 'isObject', 'canonical', 'UNAVAILABLE'];
// A second home a name may keep besides its single source.
const ALLOWED_ELSEWHERE: readonly { name: string; files: readonly string[] }[] = [
  // narrate.ts ships in the console bundle and common.ts is the contract's root: neither can import the engine.
  {
    name: 'isJsonObject',
    files: ['packages/contract/src/common.ts', 'packages/contract/src/narrate.ts'],
  },
  // The agent executor returns a sorted value rather than JSON text, so it is not canonicalJson.
  { name: 'canonical', files: ['packages/engine/src/executors/agent.ts'] },
  // TODO(D-2622): drop once the prompt-capture work lands
  {
    name: 'UNAVAILABLE',
    files: [
      'apps/api/src/services/ai-capture-service.ts',
      'apps/api/src/services/ai-request-service.ts',
    ],
  },
];
// Same-body guards the 2026-12-11 audit did not list; new ones may not join, and each goes when its lane is next touched.
const UNSWEPT_OBJECT_GUARDS = [
  'apps/api/src/docs.ts',
  'apps/api/src/lib/definition-diff.ts',
  'apps/api/src/lib/promotion-definition.ts',
  'apps/api/src/lib/redact.ts',
  'apps/api/src/lib/catalog-files.ts',
  'apps/api/src/controllers/sample-controller.ts',
  'apps/api/src/services/operator-service.ts',
  'apps/worker/src/services/eval-runner.ts',
  'apps/worker/src/services/notification-format.ts',
  'apps/worker/src/setup/demo-showcase.ts',
  'apps/worker/src/setup/trial-org.ts',
  'packages/engine/src/executors/send-email-params.ts',
  'packages/engine/src/executors/agent-params.ts',
  'packages/engine/src/executors/agent.ts',
  'packages/engine/src/executors/call-operation.ts',
  'packages/engine/src/executors/match-input.ts',
  'packages/engine/src/schema/json-schema.ts',
  'packages/db/src/repositories/health-repository.ts',
  'packages/db/src/repositories/approval-policy-repository.ts',
  'packages/db/src/repositories/eval-suite-repository.ts',
  'packages/db/src/repositories/eval-work-repository.ts',
  'packages/contract/src/idempotency.ts',
  'packages/clients/src/email/resend-transport.ts',
  'packages/clients/src/email/smtp-transport.ts',
  'packages/clients/src/mcp/mcp-client.ts',
  'packages/clients/src/oauth/client-credentials.ts',
  'packages/clients/src/oauth/github-sign-in.ts',
];
const GUARD_NAMES = ['isRecord', 'isPlainObject', 'isObject'];
const allowedFor = (name: string): readonly string[] =>
  ALLOWED_ELSEWHERE.find((entry) => entry.name === name)?.files ?? [];
const DEMO_APPROVER_HOME = 'apps/api/src/services/approval-service.ts';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

const FILES = DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir))).map((path) => ({
  rel: relative(ROOT, path).split(sep).join('/'),
  text: readFileSync(path, 'utf8'),
}));

function definersOf(name: string): string[] {
  const def = new RegExp(
    `^(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\b|const\\s+${name}\\s*=)`,
    'm',
  );
  return FILES.filter((file) => def.test(file.text)).map((file) => file.rel);
}

describe('backend reuse', () => {
  it('REQ-650: shared backend helpers are defined in one file each', () => {
    const problems: string[] = [];
    for (const name of SINGLE_SOURCE) {
      const files = definersOf(name).filter((file) => !allowedFor(name).includes(file));
      if (files.length > 1) problems.push(`${name} is defined in ${files.join(', ')}`);
    }
    for (const name of REMOVED) {
      const swept = GUARD_NAMES.includes(name) ? UNSWEPT_OBJECT_GUARDS : [];
      const files = definersOf(name).filter(
        (file) => !allowedFor(name).includes(file) && !swept.includes(file),
      );
      if (files.length > 0)
        problems.push(`${name} was folded away but is defined in ${files.join(', ')}`);
    }
    expect(problems).toEqual([]);
  });

  it('REQ-650: demo-token authorship has one spelling', () => {
    const offenders = FILES.filter(
      (file) =>
        file.rel.startsWith('apps/api/src/') &&
        file.rel !== DEMO_APPROVER_HOME &&
        file.text.includes("'demo-approver'"),
    ).map((file) => file.rel);
    expect(offenders).toEqual([]);
  });
});
