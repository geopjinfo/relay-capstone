import { randomBytes } from 'node:crypto';
import { eventTypeOf, type WebhookPayload } from '@relay/contract';
import type { DerivedDelivery, RunEvent, WebhookDeriveRepository } from '@relay/db';
import type { ChangeFeedConsumer } from './change-feed-service.js';
import { eventIdOf, toMessage } from './event-stream-service.js';

/** The deriver's cursor name in run_event_cursors. */
export const WEBHOOK_CONSUMER = 'webhooks';

const newDeliveryId = (): string => `msg_${randomBytes(12).toString('hex')}`;

/** The body a delivery sends for one run event (Standard Webhooks: type, timestamp, data). */
export function payloadOf(e: RunEvent): WebhookPayload {
  return {
    type: eventTypeOf(e.toStatus),
    timestamp: e.createdAt.toISOString(),
    data: { ...toMessage(e), workspace_id: e.workspaceId, event_id: eventIdOf(e.position) },
  };
}

/**
 * REQ-237, D-339: turns run events into delivery rows, one per enabled endpoint whose types and
 * workflow match, in the relay's cursor transaction. So a delivery is derived exactly once per
 * endpoint and event across restarts and api replicas, and an endpoint added later gets only
 * what happens after it. The worker sends them; nothing here does I/O beyond SQL.
 */
export function createWebhookDeriver(): ChangeFeedConsumer<{
  readonly webhookDerive: WebhookDeriveRepository;
}> {
  return {
    name: WEBHOOK_CONSUMER,
    async handle(events, { webhookDerive }) {
      const byWorkspace = new Map<string, RunEvent[]>();
      for (const e of events) {
        const list = byWorkspace.get(e.workspaceId);
        if (list === undefined) byWorkspace.set(e.workspaceId, [e]);
        else list.push(e);
      }
      for (const [workspaceId, list] of byWorkspace) {
        const endpoints = await webhookDerive.activeEndpoints(workspaceId);
        if (endpoints.length === 0) continue;
        const out: DerivedDelivery[] = [];
        for (const e of list) {
          const type = eventTypeOf(e.toStatus);
          for (const ep of endpoints) {
            if (!ep.eventTypes.includes(type)) continue;
            if (ep.workflowId !== null && ep.workflowId !== e.workflowId) continue;
            // A relay that lags must not hand a new endpoint what happened before it existed.
            if (e.createdAt < ep.createdAt) continue;
            out.push({
              id: newDeliveryId(),
              endpointId: ep.id,
              eventId: eventIdOf(e.position),
              eventType: type,
              payload: payloadOf(e),
            });
          }
        }
        await webhookDerive.insert(workspaceId, out);
      }
    },
  };
}
