import { readFileSync } from 'node:fs';
import { loadCatalog } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { deriveRerunPreview } from '../../../src/services/rerun-preview.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const nodes = [
  { id: 'send', type: 'notify' },
  {
    id: 'charge',
    type: 'http_request',
    params: { method: 'POST', url: 'https://api.stripe.com/v1/refunds' },
  },
  {
    id: 'crm',
    type: 'http_request',
    params: {
      method: 'POST',
      url: 'https://crm.example/notes',
      headers: { Authorization: { $connection: 'crm' } },
    },
  },
  {
    id: 'chat',
    type: 'http_request',
    params: { method: 'POST', url: 'https://hooks.slack.com/x' },
  },
  { id: 'gate', type: 'approval' },
];
const sent = (nodeId: string, stepSeq: number, status: 'succeeded' | 'failed') => ({
  nodeId,
  stepSeq,
  status,
  idempotencyKey: `run_a:${String(stepSeq)}`,
});

describe('re-run preview badges (REQ-482)', () => {
  it('REQ-482: each listed side effect carries its badge once, in list order, with declarations applied', () => {
    const result = deriveRerunPreview(
      nodes,
      [sent('send', 1, 'succeeded'), sent('charge', 2, 'succeeded'), sent('crm', 3, 'failed')],
      catalog,
      new Map([['crm', 'not_honoured' as const]]),
    );
    expect(result.effects).toEqual([
      { node_id: 'send', support: 'honoured', source: 'node_type', by: 'notify' },
      { node_id: 'charge', support: 'honoured', source: 'vendor', by: 'Stripe' },
      { node_id: 'crm', support: 'not_honoured', source: 'connection', by: 'crm' },
      { node_id: 'chat', support: 'not_honoured', source: 'vendor', by: 'Slack' },
    ]);
    expect(result.acknowledgement_required).toBe(true);
    // Badges don't lower the count: every send may repeat under the new run's keys.
    expect(result.may_repeat_up_to).toBe(3);
  });

  it('REQ-482: a node visited twice is one badge row, and an undeclared connection is unknown', () => {
    const result = deriveRerunPreview(
      nodes,
      [sent('crm', 1, 'succeeded'), sent('crm', 2, 'succeeded')],
      catalog,
    );
    expect(result.effects?.filter((e) => e.node_id === 'crm')).toEqual([
      { node_id: 'crm', support: 'unknown', source: 'connection', by: 'crm' },
    ]);
  });

  it('REQ-482: a run with no side effect to repeat needs no acknowledgement', () => {
    const result = deriveRerunPreview([{ id: 'gate', type: 'approval' }], [], catalog);
    expect(result.effects).toEqual([]);
    expect(result.acknowledgement_required).toBe(false);
  });

  it('REQ-494: a call_operation write could happen again and a read could not', () => {
    const preview = deriveRerunPreview(
      [
        {
          id: 'pay',
          type: 'call_operation',
          params: { integration: 'Pay', version: 1, operation: 'create', method: 'POST' },
        },
        {
          id: 'look',
          type: 'call_operation',
          params: { integration: 'Pay', version: 1, operation: 'get', method: 'GET' },
        },
      ],
      [],
      catalog,
    );
    expect(preview.could_happen).toEqual([{ node_id: 'pay' }]);
    expect(preview.effects).toEqual([
      { node_id: 'pay', support: 'unknown', source: 'default', by: null },
    ]);
  });
});

describe('agent MCP calls in the re-run preview (REQ-470)', () => {
  it('REQ-470: a keyed MCP tool call shows as may repeat, not known, whatever the connection declares, like any agent tool call', () => {
    const agent = [
      {
        id: 'agent',
        type: 'agent',
        params: { tools: { create: { mcp: { connection: 'tracker', tool: 'create_issue' } } } },
      },
    ];
    const preview = deriveRerunPreview(
      agent,
      [sent('agent', 2, 'succeeded')],
      catalog,
      new Map([['tracker', 'honoured' as const]]),
    );
    expect(preview.already_happened).toEqual([{ node_id: 'agent', step_seq: 2 }]);
    expect(preview.effects).toEqual([
      { node_id: 'agent', support: 'unknown', source: 'default', by: null },
    ]);
    // The badge rules don't read agent tools at all: an HTTP tool's call shows the same. Badging
    // agent calls later must decide MCP on purpose, so this pins today's answer for both.
    const http = deriveRerunPreview(
      [
        {
          id: 'agent',
          type: 'agent',
          params: {
            tools: {
              refund: { request: { method: 'POST', url: 'https://api.stripe.com/v1/refunds' } },
            },
          },
        },
      ],
      [sent('agent', 2, 'succeeded')],
      catalog,
    );
    expect(http.effects).toEqual(preview.effects);
  });
});
