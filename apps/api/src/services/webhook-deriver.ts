import { createHash } from 'node:crypto';
import { eventTypeOf, type WebhookPayload } from '@relay/contract';
import type { DerivedDelivery, RunEvent, WebhookDeriveRepository } from '@relay/db';
import type { ChangeFeedConsumer } from './change-feed-service.js';
import { eventIdOf, toMessage } from './event-stream-service.js';

/** The deriver's cursor name in run_event_cursors. */
export const WEBHOOK_CONSUMER = 'webhooks';

/**
 * A stable ID per endpoint and event. After a point-in-time restore the feed can hand out a
 * position again, so an event from a later timeline adds it; the first keeps its IDs (D-1934).
 */
export function deliveryIdOf(endpointId: string, eventId: string, timeline?: number): string {
  const key =
    timeline === undefined || timeline <= 1
      ? `${endpointId}:${eventId}`
      : `${endpointId}:${eventId}:t${String(timeline)}`;
  const hash = createHash('sha256').update(key).digest('hex');
  return `msg_${hash.slice(0, 24)}`;
}

/** The body a delivery sends for one run event (Standard Webhooks: type, timestamp, data). */
export function payloadOf(e: RunEvent): WebhookPayload {
  return {
    type: eventTypeOf(e.toStatus),
    timestamp: e.createdAt.toISOString(),
    data: { ...toMessage(e), workspace_id: e.workspaceId, event_id: eventIdOf(e.position) },
  };
}

/**
 * REQ-237, REQ-467: derives one delivery per matching enabled endpoint and committed run event.
 * The pair has a stable delivery ID and is inserted in the relay's cursor transaction.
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
          const eventId = eventIdOf(e.position);
          for (const ep of endpoints) {
            if (!ep.eventTypes.includes(type)) continue;
            if (ep.workflowId !== null && ep.workflowId !== e.workflowId) continue;
            // A relay that lags must not hand a new endpoint what happened before it existed.
            if (e.createdAt < ep.createdAt) continue;
            out.push({
              id: deliveryIdOf(ep.id, eventId, e.timeline),
              endpointId: ep.id,
              eventId,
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
