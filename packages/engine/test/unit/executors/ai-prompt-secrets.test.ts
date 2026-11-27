import { describe, expect, it } from 'vitest';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import { aiMessages } from '../../../src/executors/ai.js';
import { planNextStep } from '../../../src/planner/plan-next-step.js';
import { readEnvExample, readPackJson, readPackLines } from '../../support/pack-data.js';
import { catalog } from '../../support/plan.js';

const seeds = loadSeedWorkflows(readPackJson('seed_workflows.json'));
const env = readEnvExample();

// Every configured secret and every internal URL, plus the pieces of a URL that would leak on their own.
function forbidden(): string[] {
  const values = [...env.entries()]
    .filter(([k]) => /(TOKEN|KEY|SECRET|PASSWORD)$|_URL$|_ENDPOINT$/.test(k))
    .flatMap(([, v]) => {
      const url = URL.parse(v);
      return url === null ? [v] : [v, url.host, url.password].filter((p) => p !== '');
    });
  const secrets = seeds.flatMap((s) => (s.trigger.secret === undefined ? [] : [s.trigger.secret]));
  return [...values, ...secrets].filter((v) => v.length >= 4);
}

function bodiesFor(workflowId: string): unknown[] {
  return readPackLines('sample_payloads.jsonl').flatMap((line) =>
    typeof line === 'object' &&
    line !== null &&
    'workflow' in line &&
    'body' in line &&
    line.workflow === workflowId
      ? [line.body]
      : [],
  );
}

describe('ai prompts carry no secrets', () => {
  it('REQ-075: every seed ai prompt, rendered with the wrapper over every sample payload, has no secret or internal URL', () => {
    const banned = forbidden();
    expect(banned).toEqual(expect.arrayContaining(['change-me', 'mock-key', 'whsec_triage_501']));
    let rendered = 0;
    for (const seed of seeds) {
      for (const node of seed.nodes.filter((n) => n.type === 'ai')) {
        for (const body of [{}, ...bodiesFor(seed.id)]) {
          const outcome = planNextStep({
            runId: 'run_1',
            definition: seed,
            catalog,
            stepsExecuted: 0,
            currentNodeId: node.id,
            openStep: null,
            scope: { trigger: { body }, nodes: {} },
            stepCeiling: 1000,
            latestGate: null,
            lastSensitiveStepSeq: null,
          });
          if (outcome.kind !== 'step') throw new Error(outcome.kind);
          // An empty body leaves the prompt unresolved; that step never reaches the model.
          if (outcome.planned.result !== undefined) continue;
          const prompt = outcome.planned.input['prompt'];
          const schema = outcome.planned.input['output_schema'];
          if (typeof prompt !== 'string' || typeof schema !== 'object' || schema === null) {
            throw new Error(`seed ${seed.id} ai node ${node.id} has no prompt or schema`);
          }
          const text = aiMessages(prompt, Object.fromEntries(Object.entries(schema)))
            .map((m) => m.content)
            .join('\n');
          for (const secret of banned) expect(text).not.toContain(secret);
          rendered += 1;
        }
      }
    }
    expect(rendered).toBeGreaterThan(1);
  });
});
