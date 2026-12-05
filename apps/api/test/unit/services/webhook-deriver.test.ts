import { CreateWebhookRequest, WebhookPayload, WEBHOOK_DELIVERY_ID_PATTERN } from '@relay/contract';
import type { RunEvent, WebhookDeriveRepository, WebhookEndpointRecord } from '@relay/db';
import { expect, it, vi } from 'vitest';
import { createWebhookDeriver } from '../../../src/services/webhook-deriver.js';

const createdAt = new Date('2026-11-29T10:00:00Z');
const endpoint: WebhookEndpointRecord = {
  id: 'whk_111111111111111111111111',
  workspaceId: 'ws_default',
  kind: 'standard',
  url: 'https://example.test/events',
  description: '',
  eventTypes: ['run.succeeded', 'run.failed', 'run.cancelled', 'run.waiting_approval'],
  workflowId: null,
  secretVersion: 1,
  secretCiphertext: Buffer.alloc(0),
  disabledAt: null,
  disabledReason: null,
  failingSince: null,
  createdAt,
  updatedAt: createdAt,
};

it('REQ-467: derives each subscribed transition with a stable ID per endpoint and feed event', async () => {
  const subscription = CreateWebhookRequest.parse({
    url: endpoint.url,
    event_types: endpoint.eventTypes,
  });
  const runEvent: RunEvent = {
    position: { xactId: '10', eventId: '1' },
    workspaceId: endpoint.workspaceId,
    runId: 'run_1',
    workflowId: 'wf_1',
    seq: 1,
    fromStatus: 'running',
    toStatus: 'waiting_approval',
    currentNodeId: 'approval',
    errorCode: null,
    createdAt,
  };
  const statuses = [
    'waiting_approval',
    'succeeded',
    'failed',
    'cancelled',
    'waiting_approval',
  ] as const;
  const events = statuses.map((toStatus, i) => ({
    ...runEvent,
    seq: i + 1,
    position: { ...runEvent.position, eventId: String(i + 1) },
    toStatus,
  }));
  const activeEndpoints = vi.fn().mockResolvedValue([
    { ...endpoint, eventTypes: subscription.event_types },
    { ...endpoint, id: 'whk_222222222222222222222222', eventTypes: ['run.waiting_approval'] },
    { ...endpoint, id: 'whk_333333333333333333333333', workflowId: 'wf_other' },
  ]);
  const insert = vi.fn<WebhookDeriveRepository['insert']>().mockResolvedValue(7);
  const repos = { webhookDerive: { activeEndpoints, insert } };

  await createWebhookDeriver().handle(events, repos);
  await createWebhookDeriver().handle(events, repos);

  expect(activeEndpoints).toHaveBeenCalledWith(endpoint.workspaceId);
  expect(insert).toHaveBeenCalledTimes(2);
  const first = insert.mock.calls[0];
  expect(insert.mock.calls[1]).toEqual(first);
  const deliveries = first?.[1] ?? [];
  expect(deliveries.map((d) => d.eventType)).toEqual([
    'run.waiting_approval',
    'run.waiting_approval',
    'run.succeeded',
    'run.failed',
    'run.cancelled',
    'run.waiting_approval',
    'run.waiting_approval',
  ]);
  expect(new Set(deliveries.map((d) => d.id)).size).toBe(7);
  for (const d of deliveries) {
    expect(d.id).toMatch(WEBHOOK_DELIVERY_ID_PATTERN);
    expect(WebhookPayload.parse(d.payload)).toMatchObject({
      type: d.eventType,
      data: { event_id: d.eventId, workspace_id: endpoint.workspaceId },
    });
  }
});
