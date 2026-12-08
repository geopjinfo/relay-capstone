import type { AiHealthEnum, AiHealthNode } from '@relay/contract';
import type { AiDrift, AiHealthStep } from '@relay/db';
import type { WorkflowDefinition } from '@relay/engine';

/** An `ai` node of the definition read and the enum fields its output_schema declares. */
export interface AiNodeShape {
  readonly nodeId: string;
  /** Field, then its enum values as JSON text in schema order. */
  readonly enums: readonly { readonly field: string; readonly values: readonly string[] }[];
}

function isObject(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The definition's `ai` nodes in order, with each top-level output field that lists an enum. */
export function aiNodeShapes(def: WorkflowDefinition): readonly AiNodeShape[] {
  return def.nodes
    .filter((n) => n.type === 'ai')
    .map((n) => {
      const schema = n.params?.['output_schema'];
      const props = isObject(schema) ? schema['properties'] : undefined;
      const enums: { field: string; values: string[] }[] = [];
      if (isObject(props)) {
        for (const [field, prop] of Object.entries(props)) {
          const values = isObject(prop) ? prop['enum'] : undefined;
          if (!Array.isArray(values)) continue;
          // JSON text keeps "1" and 1 apart, and a duplicate enum entry counts once.
          enums.push({ field, values: [...new Set(values.map((v) => JSON.stringify(v)))] });
        }
      }
      return { nodeId: n.id, enums };
    });
}

/** Nearest rank: the smallest value with at least p of the sample at or below it. */
export function nearestRank(sorted: readonly number[], p: number): number {
  const at = Math.max(1, Math.ceil(p * sorted.length));
  const v = sorted[at - 1];
  if (v === undefined) throw new RangeError('nearestRank needs a non-empty sample');
  return v;
}

function nodeOf(
  nodeId: string,
  inDefinition: boolean,
  steps: readonly AiHealthStep[],
  shape: AiNodeShape | undefined,
  drift: AiDrift | undefined,
): AiHealthNode {
  let passed = 0;
  let repaired = 0;
  let schemaFailed = 0;
  let otherFailed = 0;
  const tokens: number[] = [];
  const enums = (shape?.enums ?? []).map((e) => ({
    field: e.field,
    counts: new Map(e.values.map((v) => [v, 0])),
    other: 0,
  }));
  for (const s of steps) {
    if (s.tokens !== null) tokens.push(s.tokens);
    if (s.status === 'failed') {
      if (s.errorCode === 'ai_output_invalid') schemaFailed += 1;
      else otherFailed += 1;
      continue;
    }
    if (s.repaired) repaired += 1;
    else passed += 1;
    for (const e of enums) {
      const raw = s.fields?.[e.field];
      const key = raw === undefined ? undefined : JSON.stringify(raw);
      const n = key === undefined ? undefined : e.counts.get(key);
      if (key === undefined || n === undefined) e.other += 1;
      else e.counts.set(key, n + 1);
    }
  }
  tokens.sort((a, b) => a - b);
  return {
    node_id: nodeId,
    in_definition: inDefinition,
    steps: steps.length,
    passed,
    repaired,
    schema_failed: schemaFailed,
    other_failed: otherFailed,
    tokens:
      tokens.length === 0
        ? null
        : { p50: nearestRank(tokens, 0.5), p95: nearestRank(tokens, 0.95) },
    drift:
      drift === undefined
        ? null
        : {
            day: drift.day,
            rate: drift.troubled / drift.steps,
            baseline_rate: drift.baselineTroubled / drift.baselineSteps,
            steps: drift.steps,
            baseline_steps: drift.baselineSteps,
          },
    enums: enums.map((e): AiHealthEnum => ({
      field: e.field,
      values: [...e.counts].map(([value, count]) => ({ value, count })),
      other: e.other,
    })),
  };
}

/**
 * Per-node counts (REQ-376, D-1811): the definition's `ai` nodes in order, then nodes only the
 * steps name, by id. A node a version renamed or removed keeps its row, so its past failures
 * don't vanish from the panel.
 */
export function aiHealthNodes(
  shapes: readonly AiNodeShape[],
  steps: readonly AiHealthStep[],
  drifts: readonly AiDrift[] = [],
): AiHealthNode[] {
  const driftOf = new Map(drifts.map((d) => [d.nodeId, d]));
  const byNode = new Map<string, AiHealthStep[]>();
  for (const s of steps) {
    const list = byNode.get(s.nodeId);
    if (list === undefined) byNode.set(s.nodeId, [s]);
    else list.push(s);
  }
  const known = new Set(shapes.map((s) => s.nodeId));
  // A flagged node with no step left in the window still gets its row.
  const extra = [...new Set([...byNode.keys(), ...driftOf.keys()])]
    .filter((id) => !known.has(id))
    .sort();
  return [
    ...shapes.map((shape) =>
      nodeOf(shape.nodeId, true, byNode.get(shape.nodeId) ?? [], shape, driftOf.get(shape.nodeId)),
    ),
    ...extra.map((id) => nodeOf(id, false, byNode.get(id) ?? [], undefined, driftOf.get(id))),
  ];
}
