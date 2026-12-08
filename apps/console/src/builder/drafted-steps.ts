import { createContext } from 'react';
import type { WorkflowDefinition } from '@relay/contract';

// "AI drafted" marks (REQ-328): a step keeps its mark while it is still what the compiler wrote.

/** What the describe page hands the builder it opens: the compiler's words and its steps. */
export interface DraftedHandoff {
  readonly explanation: string;
  readonly warnings: readonly string[];
  /** Choices the description left open, for the person to check (REQ-328). */
  readonly questions: readonly string[];
  readonly recorded: string | null;
  /** Each drafted step, as stable JSON keyed by id, to tell when it has been edited. */
  readonly steps: ReadonlyMap<string, string>;
}

/** The steps the canvas marks "AI drafted". */
export const DraftedContext = createContext<ReadonlySet<string>>(new Set());

// Held in memory for one page load: the mark is a hint, not a record, so a reload drops it.
const held = new Map<string, DraftedHandoff>();

/** JSON with object keys sorted, so the same step reads the same whatever order it was built in. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return value === undefined ? 'null' : JSON.stringify(value);
}

/** Each step of a definition, as the api sent it, as stable JSON keyed by id. */
export function stepsOf(nodes: unknown): Map<string, string> {
  const steps = new Map<string, string>();
  if (!Array.isArray(nodes)) return steps;
  const list: readonly unknown[] = nodes;
  for (const node of list) {
    if (typeof node === 'object' && node !== null && 'id' in node && typeof node.id === 'string') {
      steps.set(node.id, stableJson(node));
    }
  }
  return steps;
}

/** The shown steps that are still exactly what was drafted. */
export function draftedSteps(
  drafted: ReadonlyMap<string, string>,
  shown: WorkflowDefinition,
): Set<string> {
  return new Set(shown.nodes.filter((n) => drafted.get(n.id) === stableJson(n)).map((n) => n.id));
}

export function handOff(workflowId: string, handoff: DraftedHandoff): void {
  held.set(workflowId, handoff);
}

/** The handoff for this workflow, until the builder that reads it drops it. A pure read, for render. */
export function heldHandoff(workflowId: string): DraftedHandoff | null {
  return held.get(workflowId) ?? null;
}

export function dropHandoff(workflowId: string): void {
  held.delete(workflowId);
}
