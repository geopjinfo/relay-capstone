import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const WIRING_DIR = join(ROOT, 'apps/api/src/wiring');
// Every import or re-export whose source is the parent composition root, with its leading clause.
const PARENT_IMPORT =
  /\b(import|export)\s+([^;'"]*?)\s*from\s*['"]\.\.\/wiring(?:\.js)?['"]|\bimport\s*\(?\s*['"]\.\.\/wiring(?:\.js)?['"]/g;

/** The statements in `source` that load `../wiring.js` at run time (D-2732): all but `import type`. */
function valueImportsOfParent(source: string): string[] {
  return [...source.matchAll(PARENT_IMPORT)]
    .filter((m) => !(m[1] === 'import' && /^type\b/.test(m[2] ?? '')))
    .map((m) => m[0].replace(/\s+/g, ' '));
}

const MODULES = readdirSync(WIRING_DIR)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
  .map((name) => ({ name, source: readFileSync(join(WIRING_DIR, name), 'utf8') }));

describe('api wiring modules', () => {
  it('REQ-790: the guard tells a type-only import of the parent wiring from a value import', () => {
    expect(valueImportsOfParent("import type { Wiring } from '../wiring.js';")).toEqual([]);
    expect(valueImportsOfParent("import { type Wiring } from '../wiring.js';")).toHaveLength(1);
    expect(valueImportsOfParent("import { apiHooks } from '../wiring.js';")).toHaveLength(1);
    expect(valueImportsOfParent("import '../wiring.js';")).toHaveLength(1);
    expect(valueImportsOfParent("export { x } from '../wiring';")).toHaveLength(1);
    expect(valueImportsOfParent("const m = await import('../wiring.js');")).toHaveLength(1);
    expect(valueImportsOfParent("import type { A } from '../wiring-extra.js';")).toEqual([]);
  });

  it('REQ-790: modules under apps/api/src/wiring import the parent wiring as a type only', () => {
    expect(MODULES.map((m) => m.name)).toEqual(
      expect.arrayContaining([
        'approval-channels.ts',
        'connections.ts',
        'jobs.ts',
        'unit-of-work.ts',
      ]),
    );
    const offenders = MODULES.flatMap((m) =>
      valueImportsOfParent(m.source).map((statement) => `${m.name}: ${statement}`),
    );
    expect(offenders).toEqual([]);
  });
});
