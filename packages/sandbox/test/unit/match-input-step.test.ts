import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SimulateRequest } from '@relay/contract';
import { loadCatalogs, type CodeRunner } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest } from '../../src/index.js';

const raw: unknown = JSON.parse(
  readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);
const catalogs = loadCatalogs(raw, { extension: true });
const extension = catalogs.extension;
if (extension === null) throw new Error('extension catalog not loaded');

// Routing never runs code; a runner that would fail proves it isn't asked.
const unused: CodeRunner = { run: () => Promise.reject(new Error('code runner was called')) };

const request = (body: Record<string, unknown>) =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_sim_route',
      name: 'sim route',
      trigger: { type: 'manual' },
      entry: 'shape',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'shape',
          type: 'match_input',
          params: {
            value: '{{trigger.body}}',
            routing: {
              cases: [{ route: 'order', schema: { type: 'object', required: ['order_id'] } }],
              default: 'other',
            },
          },
          next: 'is_order',
        },
        {
          id: 'is_order',
          type: 'condition',
          params: { left: '{{nodes.shape.output.route}}', op: 'equals', right: 'order' },
          on_true: null,
          on_false: null,
        },
      ],
    },
    trigger: { body },
  });

const options = {
  validation: {},
  stepCeiling: DEFAULT_STEP_CEILING,
  code: { extension, runner: unused, runCreatedAtMs: 0 },
};

describe('match_input in the simulator (REQ-623)', () => {
  it('REQ-623: the simulator routes as the worker does, and a condition branches on the route', async () => {
    const order = await simulateRequest(catalogs.pack, request({ order_id: 'A1' }), options);
    if (!order.ok) throw new Error(order.refusal.message);
    expect(order.events[0]).toMatchObject({
      node_type: 'match_input',
      status: 'succeeded',
      output: { route: 'order', matched: true, case_index: 0 },
    });
    expect(order.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });

    const other = await simulateRequest(catalogs.pack, request({ text: 'hi' }), options);
    if (!other.ok) throw new Error(other.refusal.message);
    expect(other.events[0]).toMatchObject({
      output: { route: 'other', matched: false, case_index: null },
    });
  });

  it('REQ-623: without the extension the simulator refuses a match_input step, as publish does', async () => {
    const result = await simulateRequest(catalogs.pack, request({ order_id: 'A1' }), {
      validation: {},
      stepCeiling: DEFAULT_STEP_CEILING,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.details[0]).toMatchObject({ code: 'invalid_node_type' });
  });
});
