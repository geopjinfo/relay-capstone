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
// Helpers the backend audit found copied (D-2621), each with the one file that may define it;
// add a row when a later audit finds another.
const SINGLE_SOURCE: Readonly<Record<string, string>> = {
  sessionWorkspace: 'apps/api/src/routes/session-workspace.ts',
  actorName: 'apps/api/src/lib/actor-name.ts',
};
// Replaced by a shared helper: no file may define these again.
const REMOVED = ['authorOf'];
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
    `^(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\b|const\\s+${name}\\s*=)`,
    'm',
  );
  return FILES.filter((file) => def.test(file.text)).map((file) => file.rel);
}

describe('backend reuse', () => {
  it('REQ-790: each shared backend helper is defined in its home file only', () => {
    const problems: string[] = [];
    for (const [name, home] of Object.entries(SINGLE_SOURCE)) {
      const files = definersOf(name);
      if (files.length !== 1 || files[0] !== home) {
        problems.push(`${name} must be defined once, in ${home}; found in [${files.join(', ')}]`);
      }
    }
    for (const name of REMOVED) {
      const files = definersOf(name);
      if (files.length > 0)
        problems.push(`${name} was replaced but is defined in ${files.join(', ')}`);
    }
    expect(problems).toEqual([]);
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
