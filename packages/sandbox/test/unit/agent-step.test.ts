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

const unused: CodeRunner = { run: () => Promise.reject(new Error('code runner was called')) };
const options = {
  validation: { agentNode: true },
  stepCeiling: DEFAULT_STEP_CEILING,
  code: { extension, runner: unused, runCreatedAtMs: 0 },
};

const args = {
  type: 'object',
  properties: { order_id: { type: 'string' } },
  required: ['order_id'],
  additionalProperties: false,
};

const request = (fixtures: Record<string, unknown>) =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_sim_agent',
      name: 'sim agent',
      trigger: { type: 'manual' },
      entry: 'agent',
      limits: { max_steps: 20 },
      nodes: [
        {
          id: 'agent',
          type: 'agent',
          params: {
            prompt: 'Decide on {{trigger.body.order_id}}',
            output_schema: {
              type: 'object',
              properties: { decision: { type: 'string', enum: ['refund', 'deny'] } },
              required: ['decision'],
              additionalProperties: false,
            },
            max_turns: 3,
            tools: {
              lookup_order: {
                description: 'Reads an order by id.',
                input_schema: args,
                request: { method: 'GET', url: 'https://shop.example.test/orders' },
              },
              refund: {
                description: 'Refunds an order.',
                input_schema: args,
                request: { method: 'POST', url: 'https://shop.example.test/refunds' },
              },
            },
          },
          next: 'tell',
        },
        {
          id: 'tell',
          type: 'notify',
          params: {
            channel: 'chat',
            to: '#support',
            message: '{{nodes.agent.output.result.decision}}',
          },
          next: null,
        },
      ],
    },
    trigger: { body: { order_id: 'ord_1' } },
    ...fixtures,
  });

const trace = (events: readonly { type: string }[]) =>
  events.map((e) =>
    'node_type' in e && 'status' in e ? `${String(e.node_type)}:${String(e.status)}` : e.type,
  );

describe('agent steps in the simulator (REQ-286, REQ-344)', () => {
  it('REQ-344: each turn answers from its fixture, and a read tool call returns its fixture', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({
        ai: {
          agent: {
            turns: [
              { action: 'call_tool', tool: 'lookup_order', arguments: { order_id: 'ord_1' } },
              { action: 'finish', result: { decision: 'deny' } },
            ],
          },
        },
        tools: { agent: { lookup_order: { status: 200, body: { status: 'shipped' } } } },
      }),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(trace(result.events)).toEqual([
      'agent:succeeded',
      'agent_tool:succeeded',
      'agent:succeeded',
      'notify:succeeded',
      'end',
    ]);
    expect(result.events[1]).toMatchObject({
      seq: 2,
      output: { status: 'tool_result', http_status: 200, body: { status: 'shipped' } },
      sent: [{ method: 'GET' }],
    });
    expect(result.events.at(-2)).toMatchObject({ input: { message: 'deny' } });
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-344: a write tool waits for its own approval, then sends under the same step', async () => {
    const turns = [
      { action: 'call_tool', tool: 'refund', arguments: { order_id: 'ord_1' } },
      { action: 'finish', result: { decision: 'refund' } },
    ];
    const approved = await simulateRequest(
      catalogs.pack,
      request({ ai: { agent: { turns } } }),
      options,
    );
    if (!approved.ok) throw new Error(approved.refusal.message);
    expect(trace(approved.events)).toEqual([
      'agent:succeeded',
      'approval',
      'agent_tool:succeeded',
      'agent:succeeded',
      'notify:succeeded',
      'end',
    ]);
    expect(approved.events[2]).toMatchObject({ seq: 2, sent: [{ method: 'POST' }] });

    const rejected = await simulateRequest(
      catalogs.pack,
      request({ ai: { agent: { turns } }, approvals: { agent: 'reject' } }),
      options,
    );
    if (!rejected.ok) throw new Error(rejected.refusal.message);
    expect(trace(rejected.events)).toEqual(['agent:succeeded', 'approval', 'end']);
    expect(rejected.events.at(-1)).toMatchObject({ type: 'end', status: 'cancelled' });
  });

  it('REQ-344: a refused tool call fails the run, and an agent past its fixtures finishes with a result made from its schema', async () => {
    const refused = await simulateRequest(
      catalogs.pack,
      request({
        ai: {
          agent: {
            turns: [
              { action: 'call_tool', tool: 'lookup_order', arguments: { order_id: 'ord_1' } },
            ],
          },
        },
        tools: { agent: { lookup_order: { status: 404, body: {} } } },
      }),
      options,
    );
    if (!refused.ok) throw new Error(refused.refusal.message);
    expect(refused.events.at(-1)).toMatchObject({ type: 'end', status: 'failed' });

    const made = await simulateRequest(catalogs.pack, request({}), options);
    if (!made.ok) throw new Error(made.refusal.message);
    expect(made.events[0]).toMatchObject({
      node_type: 'agent',
      status: 'succeeded',
      output: { status: 'final', turn: 1 },
    });
    expect(made.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-344: stop_after on an agent stops after its final turn, not after the first', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({
        stop_after: 'agent',
        ai: {
          agent: {
            turns: [
              { action: 'call_tool', tool: 'lookup_order', arguments: { order_id: 'ord_1' } },
              { action: 'finish', result: { decision: 'deny' } },
            ],
          },
        },
      }),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(trace(result.events)).toEqual([
      'agent:succeeded',
      'agent_tool:succeeded',
      'agent:succeeded',
      'end',
    ]);
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'stopped' });
  });
});
