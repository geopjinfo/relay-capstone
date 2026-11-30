import type { DiffChange } from '@relay/contract';
import type { WorkflowDefinition } from '@relay/engine';
import { canonicalJson } from './canonical-json.js';
import { redactDefinition } from './redact.js';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The definition as plain JSON with nodes keyed by id, so their order is no change. */
function keyed(def: unknown): Record<string, unknown> {
  const plain: unknown = JSON.parse(JSON.stringify(def));
  if (!isRecord(plain)) return {};
  const nodes = Array.isArray(plain['nodes']) ? plain['nodes'] : [];
  const byId: Record<string, unknown> = {};
  for (const node of nodes) {
    if (isRecord(node) && typeof node['id'] === 'string') byId[node['id']] = node;
  }
  return { ...plain, nodes: byId };
}

function at(root: unknown, path: readonly string[]): unknown {
  let cur = root;
  for (const seg of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * The structural difference between two definitions (REQ-221): every added, removed or changed
 * value by path, objects walked key by key and nodes matched by id, other arrays compared whole.
 * Equality is read from the definitions as stored, so a changed webhook secret or credential
 * header counts, but the values shown come from their redacted copies (REQ-045).
 */
export function diffDefinitions(from: WorkflowDefinition, to: WorkflowDefinition): DiffChange[] {
  const raw = [keyed(from), keyed(to)] as const;
  const shown = [keyed(redactDefinition(from)), keyed(redactDefinition(to))] as const;
  const out: DiffChange[] = [];
  // Plain JSON already: `keyed` round-trips each definition through JSON.
  const value = (side: 0 | 1, path: readonly string[]): unknown => at(shown[side], path);

  const walk = (a: unknown, b: unknown, path: string[]): void => {
    if (canonicalJson(a) === canonicalJson(b)) return;
    if (a === undefined) {
      out.push({ path, kind: 'added', after: value(1, path) });
      return;
    }
    if (b === undefined) {
      out.push({ path, kind: 'removed', before: value(0, path) });
      return;
    }
    if (isRecord(a) && isRecord(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
      for (const k of keys) walk(a[k], b[k], [...path, k]);
      return;
    }
    out.push({ path, kind: 'changed', before: value(0, path), after: value(1, path) });
  };

  walk(raw[0], raw[1], []);
  return out;
}
