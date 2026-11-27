import { loadCatalog } from '../../src/catalog/load-catalog.js';
import { parseDefinition } from '../../src/definition/definition.js';
import type { GateRow } from '../../src/gate/gate.js';
import { planNextStep, type PlannedStep } from '../../src/planner/plan-next-step.js';
import type { TemplateScope } from '../../src/templates/resolve.js';
import { readPackJson } from './pack-data.js';

export const catalog = loadCatalog(readPackJson('node_catalog.json'));

/** Plans step 1 of a one-node workflow, the way the worker would, so executors get a real PlannedStep. */
export function plannedNode(
  node: Record<string, unknown>,
  body: unknown = {},
  latestGate: GateRow | null = null,
  lastSensitiveStepSeq: number | null = null,
): PlannedStep {
  const parsed = parseDefinition({
    id: 'wf_t',
    name: 't',
    trigger: { type: 'manual' },
    entry: 'n1',
    limits: { max_steps: 5 },
    nodes: [{ id: 'n1', next: null, ...node }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const scope: TemplateScope = { trigger: { body }, nodes: {} };
  const outcome = planNextStep({
    runId: 'run_1',
    definition: parsed.definition,
    catalog,
    stepsExecuted: 0,
    currentNodeId: 'n1',
    openStep: null,
    scope,
    stepCeiling: 1000,
    latestGate,
    lastSensitiveStepSeq,
  });
  if (outcome.kind !== 'step') throw new Error(`unexpected plan ${outcome.kind}`);
  return outcome.planned;
}
