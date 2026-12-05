import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { outputSchemaOf } from './data-sources.js';
import { templateParts } from './template-parts.js';

/**
 * The condition builder's model (REQ-320): what the right side can be when the left is a field
 * with known choices, and whether a numeric comparison can work. The server stays the judge;
 * this only words what publish lint and the engine will say.
 */

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (v: unknown, key: string): unknown =>
  isObject(v) && Object.hasOwn(v, key) ? v[key] : undefined;

/** The longest branch name the layout sidecar keeps (`WorkflowUiNode.branch_labels`). */
export const BRANCH_NAME_MAX = 60;
// A select of thousands of values helps nobody; past this the right side stays free text.
const MAX_CHOICES = 100;

export const isNumericOp = (op: unknown): boolean => op === 'greater_than' || op === 'less_than';

// The engine's rule (executors/condition.ts): a decimal number, exponent allowed; a parity test
// holds the two together, since the console can't import the engine (D-981's reason).
const NUMBER = /^\s*-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

export function asNumber(text: string): number | undefined {
  if (!NUMBER.test(text)) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * The one data path a side holds when it is exactly one `{{...}}` and nothing else. `padded` also
 * takes spaces around it: a number still parses through them, but an equals compare keeps them.
 */
export function onlyRef(text: unknown, padded = false): string | null {
  if (typeof text !== 'string') return null;
  const parts = templateParts(padded ? text.trim() : text);
  const [part] = parts;
  return parts.length === 1 && part?.kind === 'ref' && part.ref.kind !== 'not_data'
    ? part.ref.path
    : null;
}

function schemaAt(schema: unknown, field: readonly string[]): unknown {
  let at = schema;
  for (const key of field) at = own(own(at, 'properties'), key);
  return at;
}

/** The schema of the field a data path reads, when the trigger or the step says what it is. */
function fieldSchema(
  definition: WorkflowDefinition,
  catalog: readonly CatalogNode[],
  path: string,
): unknown {
  const [root, second, , ...rest] = path.split('.');
  if (root === 'trigger') return schemaAt(definition.usage?.input_schema, path.split('.').slice(2));
  const node = definition.nodes.find((n) => n.id === second);
  return node === undefined ? undefined : schemaAt(outputSchemaOf(node, catalog), rest);
}

/** The enum a data path's field declares, or `true`/`false` for a boolean; null when nothing says. */
function declaredValues(
  definition: WorkflowDefinition,
  catalog: readonly CatalogNode[],
  path: string,
): readonly unknown[] | null {
  const schema = fieldSchema(definition, catalog, path);
  const values = own(schema, 'enum');
  if (Array.isArray(values)) {
    const list: readonly unknown[] = values;
    return list;
  }
  return own(schema, 'type') === 'boolean' ? [true, false] : null;
}

/**
 * The values the left side can take, as the text the engine compares, or null when nothing says.
 * An enum gives its values; a boolean gives `true` and `false`, which is how the engine renders it.
 */
export function choicesFor(
  definition: WorkflowDefinition,
  catalog: readonly CatalogNode[],
  left: unknown,
): string[] | null {
  const path = onlyRef(left);
  if (path === null) return null;
  const values = declaredValues(definition, catalog, path);
  if (values === null) return null;
  const words = values.flatMap((v) =>
    typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
      ? [String(v)]
      : [],
  );
  const unique = [...new Set(words)];
  return unique.length === 0 || unique.length > MAX_CHOICES ? null : unique;
}

// Lint's rule: a number, or text the engine reads as one. null and booleans never are.
const numeric = (v: unknown): boolean =>
  typeof v === 'number' || (typeof v === 'string' && asNumber(v) !== undefined);

const SHOWN = 5;

/**
 * Why a numeric comparison can't work on one side, or null. A literal must be a number; a field
 * whose declared values are none of them numbers never is. A field that declares nothing could be.
 */
export function numericProblem(
  definition: WorkflowDefinition,
  catalog: readonly CatalogNode[],
  side: unknown,
): string | null {
  if (typeof side !== 'string') return null;
  // Read as lint reads it: a side with no complete `{{...}}` is a literal, even with a lone `{{`.
  if (!templateParts(side).some((p) => p.kind === 'ref')) {
    return asNumber(side) === undefined ? `"${side}" isn't a number` : null;
  }
  const path = onlyRef(side, true);
  const values = path === null ? null : declaredValues(definition, catalog, path);
  if (values === null || values.some(numeric)) return null;
  if (values.length === 0) return 'it has no values it can take';
  const shown = values.slice(0, SHOWN).map((v) => JSON.stringify(v));
  const more = values.length > SHOWN ? ` and ${String(values.length - SHOWN)} more` : '';
  return `it is one of ${shown.join(', ')}${more}, none a number`;
}

export interface BranchNames {
  readonly on_true?: string;
  readonly on_false?: string;
}

/** A branch name as kept: one line, trimmed, capped. Empty means the plain Yes or No. */
export function branchName(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, BRANCH_NAME_MAX);
}
