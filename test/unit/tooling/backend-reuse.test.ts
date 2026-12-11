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
// Helpers the backend audit found copied (D-2621, D-2622), each with the one file that may define
// it; add a row when a later audit finds another.
const SINGLE_SOURCE: Readonly<Record<string, string>> = {
  sessionWorkspace: 'apps/api/src/routes/session-workspace.ts',
  actorName: 'apps/api/src/lib/actor-name.ts',
  isJsonObject: 'packages/engine/src/json-object.ts',
  canonicalJson: 'apps/api/src/lib/canonical-json.ts',
  INTERNAL_ERROR_MESSAGE: 'apps/api/src/services/result.ts',
};
// Replaced by a shared helper: no file may define these again, outside ALLOWED_ELSEWHERE.
const REMOVED = ['authorOf', 'isRecord', 'isPlainObject', 'isObject', 'canonical', 'UNAVAILABLE'];
const ALLOWED_ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  // Browser entries may not import the engine, so the contract keeps one twin (D-2622).
  isJsonObject: ['packages/contract/src/json-object.ts'],
  // The agent executor's canonical returns a sorted value; recorded-provider's is a local value.
  canonical: [
    'packages/engine/src/executors/agent.ts',
    'packages/clients/src/ai/recorded-provider.ts',
  ],
  // TODO(D-2622): drop once the prompt-capture work lands; its branch edits these two files.
  UNAVAILABLE: [
    'apps/api/src/services/ai-capture-service.ts',
    'apps/api/src/services/ai-request-service.ts',
  ],
};
// Same-body object guards the audit didn't list (D-2622). The list only shrinks: a file leaves
// when its copy goes, and no file joins.
const UNSWEPT_OBJECT_GUARDS: readonly string[] = [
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
// Where `demo-approver` still belongs: it names who decided an approval, not who wrote a version.
const DEMO_APPROVER_FILES = new Set([
  'apps/api/src/services/approval-service.ts',
  'apps/api/src/services/demo-service.ts',
]);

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
    `^\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\b|const\\s+${name}\\s*[=:])`,
    'm',
  );
  return FILES.filter((file) => def.test(file.text)).map((file) => file.rel);
}

describe('backend reuse', () => {
  it('REQ-790: each shared backend helper is defined in its home file only', () => {
    const problems: string[] = [];
    for (const [name, home] of Object.entries(SINGLE_SOURCE)) {
      const allowed = ALLOWED_ELSEWHERE[name] ?? [];
      const files = definersOf(name).filter((file) => !allowed.includes(file));
      if (files.length !== 1 || files[0] !== home) {
        problems.push(`${name} must be defined once, in ${home}; found in [${files.join(', ')}]`);
      }
    }
    for (const name of REMOVED) {
      const allowed = [
        ...(ALLOWED_ELSEWHERE[name] ?? []),
        ...(GUARD_NAMES.includes(name) ? UNSWEPT_OBJECT_GUARDS : []),
      ];
      const files = definersOf(name).filter((file) => !allowed.includes(file));
      if (files.length > 0)
        problems.push(`${name} was replaced but is defined in ${files.join(', ')}`);
    }
    expect(problems).toEqual([]);
  });

  it('REQ-790: the unswept object-guard list only shrinks', () => {
    const stale = UNSWEPT_OBJECT_GUARDS.filter((file) =>
      GUARD_NAMES.every((name) => !definersOf(name).includes(file)),
    );
    expect(stale).toEqual([]);
  });

  it('REQ-790: demo-token authorship has one spelling', () => {
    const offenders = FILES.filter(
      (file) =>
        file.rel.startsWith('apps/api/src/') &&
        !DEMO_APPROVER_FILES.has(file.rel) &&
        file.text.includes('demo-approver'),
    ).map((file) => file.rel);
    expect(offenders).toEqual([]);
  });
});
