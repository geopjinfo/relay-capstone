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
const SINGLE_SOURCE = ['sessionWorkspace', 'authorOf', 'actorName'];
const REMOVED = ['authorOf'];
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
      const files = definersOf(name);
      if (files.length > 1) problems.push(`${name} is defined in ${files.join(', ')}`);
      if (REMOVED.includes(name) && files.length > 0) {
        problems.push(`${name} was replaced by actorName but is defined in ${files.join(', ')}`);
      }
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
