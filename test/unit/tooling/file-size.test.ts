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
const MAX_LINES = 800;

// Files over the cap when it landed (D-2623), each with a ceiling it may not grow past. Lower a
// ceiling when a file shrinks and drop the entry once it is under the cap; never raise one.
const SIZE_BASELINE: Readonly<Record<string, number>> = {
  'apps/api/src/wiring.ts': 4300,
  'apps/api/src/config.ts': 2050,
  'packages/engine/src/validate/validate-definition.ts': 1800,
  'packages/db/src/schema/tables.ts': 1700,
  'apps/worker/src/services/step-service.ts': 1650,
  'apps/worker/src/config.ts': 1400,
  'apps/worker/src/compose.ts': 1350,
  'apps/api/src/services/trigger-service.ts': 1300,
  'apps/api/src/services/workflow-service.ts': 1250,
  'packages/db/src/repositories/run-repository.ts': 1250,
  'packages/db/src/repositories/job-repository.ts': 1250,
  'packages/contract/src/index.ts': 1100,
  'packages/db/src/index.ts': 1000,
  'packages/contract/src/flags.ts': 900,
};
const BASELINE_CAP = 14;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

const SIZES = new Map(
  DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir))).map((path) => [
    relative(ROOT, path).split(sep).join('/'),
    readFileSync(path, 'utf8').split('\n').length - 1,
  ]),
);

describe('backend file size', () => {
  it(`REQ-650: no backend source file is over ${String(MAX_LINES)} lines unless baselined`, () => {
    const over = [...SIZES].filter(
      ([file, lines]) => lines > MAX_LINES && SIZE_BASELINE[file] === undefined,
    );
    expect(over).toEqual([]);
  });

  it('REQ-650: a baselined file stays under its ceiling', () => {
    const grown = Object.entries(SIZE_BASELINE).filter(
      ([file, ceiling]) => (SIZES.get(file) ?? 0) > ceiling,
    );
    expect(grown).toEqual([]);
  });

  it('REQ-650: the size baseline only shrinks', () => {
    const stale = Object.keys(SIZE_BASELINE).filter((file) => (SIZES.get(file) ?? 0) <= MAX_LINES);
    expect(stale).toEqual([]);
    expect(Object.keys(SIZE_BASELINE).length).toBeLessThanOrEqual(BASELINE_CAP);
  });
});
