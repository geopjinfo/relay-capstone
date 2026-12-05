import type { WorkflowDefinition } from '@relay/contract';
import { readRef, templateParts } from './template-parts.js';

/**
 * Reference-safe renames for an AI step's answers (REQ-321): what other steps read from the step
 * follows the new name, so a rename never leaves a `{{...}}` pointing at nothing.
 */

type Rewrite = (text: string) => string;

function mapStrings(value: unknown, f: Rewrite): unknown {
  if (typeof value === 'string') return f(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, f));
  if (typeof value === 'object' && value !== null) return mapObject(value, f);
  return value;
}

function mapObject(value: object, f: Rewrite): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, f)]));
}

function renamePath(path: string, id: string, from: string, to: string): string | null {
  const ref = readRef(path);
  if (ref.kind !== 'node' || ref.nodeId !== id || ref.field[0] !== from) return null;
  return ['nodes', id, 'output', to, ...ref.field.slice(1)].join('.');
}

// A composer fence names its input; it moves with the reference, so the prompt still reads back.
const FENCE_OPEN = /(<data tag="[a-z0-9]{12}" from=")([^"\n]*)(">)/g;

/** `text` with each reference to `nodes.<id>.output.<from>…` moved to `<to>`; the rest as typed. */
export function renameInText(text: string, id: string, from: string, to: string): string {
  if (!text.includes('{{')) return text;
  return templateParts(text)
    .map((p) => {
      if (p.kind === 'text') {
        return p.text.replace(FENCE_OPEN, (whole, open: string, path: string, close: string) => {
          const moved = renamePath(path, id, from, to);
          return moved === null ? whole : `${open}${moved}${close}`;
        });
      }
      if (p.ref.kind === 'not_data') return p.raw;
      const moved = renamePath(p.ref.path, id, from, to);
      return moved === null ? p.raw : `{{${moved}}}`;
    })
    .join('');
}

/** Every step's params with references to answer `from` of step `id` renamed to `to`. */
export function renameAnswerRefs(
  definition: WorkflowDefinition,
  id: string,
  from: string,
  to: string,
): WorkflowDefinition {
  if (from === to) return definition;
  return {
    ...definition,
    nodes: definition.nodes.map((n) =>
      n.params === undefined
        ? n
        : {
            ...n,
            params: mapObject(n.params, (t) => renameInText(t, id, from, to)),
          },
    ),
  };
}

/** Whether `left` is exactly one reference to answer `field` of step `id`, and nothing else. */
function readsAnswer(left: unknown, id: string, field: string): boolean {
  if (typeof left !== 'string') return false;
  const parts = templateParts(left.trim());
  const [only] = parts;
  return (
    parts.length === 1 &&
    only?.kind === 'ref' &&
    only.ref.kind === 'node' &&
    only.ref.nodeId === id &&
    only.ref.field.length === 1 &&
    only.ref.field[0] === field
  );
}

/**
 * Conditions that compare answer `field` of step `id` with the choice `from` now compare with
 * `to`, so renaming a choice keeps every branch on it.
 */
export function renameChoiceCompares(
  definition: WorkflowDefinition,
  id: string,
  field: string,
  from: string,
  to: string,
): WorkflowDefinition {
  if (from === to) return definition;
  return {
    ...definition,
    nodes: definition.nodes.map((n) =>
      n.type === 'condition' &&
      n.params?.['right'] === from &&
      readsAnswer(n.params['left'], id, field)
        ? { ...n, params: { ...n.params, right: to } }
        : n,
    ),
  };
}
