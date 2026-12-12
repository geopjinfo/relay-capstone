import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const WIRING_DIR = join(ROOT, 'apps/api/src/wiring');
// The composition root itself, `apps/api/src/wiring.ts`, without its extension.
const PARENT = resolve(ROOT, 'apps/api/src/wiring');

/** Whether `specifier`, written in `file`, names the parent composition root. */
function namesParent(file: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false;
  return resolve(dirname(file), specifier).replace(/\.(js|ts)$/, '') === PARENT;
}

/**
 * The statements in `source` that load the parent `wiring.ts` at run time (D-2732): all but
 * `import type`. Parsed rather than pattern-matched, so comments and strings can't hide one (D-2916).
 */
function valueImportsOfParent(source: string, file = join(WIRING_DIR, 'module.ts')): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const target =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : undefined;
    const typeOnly =
      ts.isImportDeclaration(node) &&
      node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
    if (target !== undefined && ts.isStringLiteral(target) && namesParent(file, target.text)) {
      if (!typeOnly) found.push(node.getText(sf).replace(/\s+/g, ' '));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const MODULES = readdirSync(WIRING_DIR, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
  .map((name) => ({ name, file: join(WIRING_DIR, name) }))
  .map((m) => ({ ...m, source: readFileSync(m.file, 'utf8') }));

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

  it('REQ-790: a value import after a comment that mentions import type is still caught', () => {
    const source = "// import type is fine here\nimport { apiHooks } from '../wiring.js';";
    expect(valueImportsOfParent(source)).toHaveLength(1);
    expect(
      valueImportsOfParent("/* import type */ import { apiHooks } from '../wiring.js';"),
    ).toHaveLength(1);
  });

  it('REQ-790: a module nested deeper under wiring/ is held to the same rule', () => {
    const nested = join(WIRING_DIR, 'slack', 'replies.ts');
    expect(
      valueImportsOfParent("import { apiHooks } from '../../wiring.js';", nested),
    ).toHaveLength(1);
    expect(valueImportsOfParent("import type { Wiring } from '../../wiring.js';", nested)).toEqual(
      [],
    );
    // From one level down, `../wiring.js` is wiring/wiring.ts, not the composition root.
    expect(valueImportsOfParent("import { x } from '../wiring.js';", nested)).toEqual([]);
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
      valueImportsOfParent(m.source, m.file).map((statement) => `${m.name}: ${statement}`),
    );
    expect(offenders).toEqual([]);
  });
});
