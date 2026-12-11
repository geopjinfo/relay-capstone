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
// The two files that may spell out the object guard; every other file imports it.
const GUARD_HOMES = new Set([
  'packages/engine/src/json-object.ts',
  'packages/contract/src/json-object.ts',
]);
// Files that keep an object check of this exact shape, each with why.
const BODY_ALLOWED: Readonly<Record<string, string>> = {
  'apps/api/src/lib/approval-receipt.ts': 'part of a stricter plain-object (prototype) check',
  'apps/api/src/lib/catalog-schema.ts': 'inline narrowing of a schema property, not a named guard',
  'apps/api/src/services/integration-service.ts': 'isSchema also accepts booleans and narrows Json',
  'apps/api/src/services/workspace-template-service.ts':
    'inline narrowing of redacted params; one check adds a key-count test',
  'packages/engine/src/executors/http-request-params.ts':
    'inline narrowing of two params, not a named guard',
  'packages/clients/src/ai/openai-compatible-provider.ts':
    'isSchema narrows to JsonSchema, not a plain object',
};
// The guard body under any name, null check first or second: one identifier tested three times.
const GUARD_BODY = new RegExp(
  [
    String.raw`typeof\s+(\w+)\s*===\s*'object'\s*&&\s*\1\s*!==\s*null\s*&&\s*!Array\.isArray\(\s*\1\s*\)`,
    String.raw`(\w+)\s*!==\s*null\s*&&\s*typeof\s+\2\s*===\s*'object'\s*&&\s*!Array\.isArray\(\s*\2\s*\)`,
  ].join('|'),
);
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
      const allowed = ALLOWED_ELSEWHERE[name] ?? [];
      const files = definersOf(name).filter((file) => !allowed.includes(file));
      if (files.length > 0)
        problems.push(`${name} was replaced but is defined in ${files.join(', ')}`);
    }
    expect(problems).toEqual([]);
  });

  it('REQ-790: no file spells out the object guard body outside its two homes', () => {
    const offenders = FILES.filter(
      (file) =>
        GUARD_BODY.test(file.text) && !GUARD_HOMES.has(file.rel) && !(file.rel in BODY_ALLOWED),
    ).map((file) => file.rel);
    expect(offenders).toEqual([]);
    // An allowance whose file no longer has the shape is stale and comes off the list.
    const stale = Object.keys(BODY_ALLOWED).filter(
      (rel) => !FILES.some((file) => file.rel === rel && GUARD_BODY.test(file.text)),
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
