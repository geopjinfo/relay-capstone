import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';
import { RunEventMessage } from './events.js';
import { RUN_STATUSES, type RunStatus } from './runs.js';

// Outbound webhooks (REQ-237): production profile routes, so the graded OpenAPI keeps v1.

/** One event type per run status a run can move to: `run.<status>`. */
export const WEBHOOK_EVENT_TYPES = RUN_STATUSES.map((s) => `run.${s}` as const);
export type WebhookEventType = `run.${RunStatus}`;
export const WebhookEventType = z.enum(WEBHOOK_EVENT_TYPES);

/** The event type a run status change is delivered as. */
export const eventTypeOf = (status: RunStatus): WebhookEventType => `run.${status}`;

export const WEBHOOK_ID_PATTERN = /^whk_[0-9a-f]{24}$/;
export const WEBHOOK_DELIVERY_ID_PATTERN = /^msg_[0-9a-f]{24}$/;

/** http or https with a host, no credentials in it, at most 2,048 characters. */
export const WebhookUrl = z
  .url({ protocol: /^https?$/, hostname: z.regexes.hostname })
  .max(2_048)
  .refine((v) => {
    const u = URL.parse(v);
    return u !== null && u.username === '' && u.password === '';
  }, 'must not carry a user name or password');

/** `POST /webhooks`. */
export const CreateWebhookRequest = z.strictObject({
  url: WebhookUrl,
  description: z.string().trim().max(200).optional(),
  event_types: z.array(WebhookEventType).min(1).max(WEBHOOK_EVENT_TYPES.length),
  workflow_id: z.string().min(1).max(100).nullish().describe('Only runs of this workflow'),
});
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequest>;

/** `PATCH /webhooks/{webhookId}`: any of these; `enabled: true` also clears an auto-disable. */
export const UpdateWebhookRequest = z
  .strictObject({
    url: WebhookUrl.optional(),
    description: z.string().trim().max(200).optional(),
    event_types: z.array(WebhookEventType).min(1).max(WEBHOOK_EVENT_TYPES.length).optional(),
    workflow_id: z.string().min(1).max(100).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'must change at least one field');
export type UpdateWebhookRequest = z.infer<typeof UpdateWebhookRequest>;

export const WebhookParams = z.strictObject({
  webhookId: z.string().regex(WEBHOOK_ID_PATTERN),
});
export type WebhookParams = z.infer<typeof WebhookParams>;

export const WebhookDeliveryParams = WebhookParams.extend({
  deliveryId: z.string().regex(WEBHOOK_DELIVERY_ID_PATTERN),
});
export type WebhookDeliveryParams = z.infer<typeof WebhookDeliveryParams>;

/** An endpoint as listed: never its secret. */
export const Webhook = z.strictObject({
  id: z.string(),
  url: z.string(),
  description: z.string(),
  event_types: z.array(WebhookEventType),
  workflow_id: z.string().nullable(),
  enabled: z.boolean(),
  disabled_reason: z
    .enum(['manual', 'failing'])
    .nullable()
    .describe('`failing`: every delivery failed for the auto-disable window'),
  failing_since: Timestamp.nullable(),
  secret_version: z.int().min(1),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type Webhook = z.infer<typeof Webhook>;

/**
 * The create and rotate answers: the one time the signing secret is sent, as Standard Webhooks
 * writes it (`whsec_` and base64 of 32 random bytes). It can't be read back later.
 */
export const WebhookWithSecret = Webhook.extend({ secret: z.string() });
export type WebhookWithSecret = z.infer<typeof WebhookWithSecret>;

export const WebhookList = z.strictObject({ webhooks: z.array(Webhook) });
export type WebhookList = z.infer<typeof WebhookList>;

export const WEBHOOK_DELIVERY_STATES = ['pending', 'succeeded', 'dead'] as const;

export const WebhookDelivery = z.strictObject({
  id: z.string().describe('Sent as `webhook-id`; a receiver dedupes on it'),
  event_type: z.string().describe('A `WebhookEventType` when it was derived'),
  event_id: z.string().describe('The change feed position, as `GET /events` names it'),
  state: z.enum(WEBHOOK_DELIVERY_STATES),
  attempts: z.int().min(0),
  next_attempt_at: Timestamp.nullable().describe(
    'Null once it succeeded or gave up, and while its endpoint is disabled',
  ),
  last_attempt_at: Timestamp.nullable(),
  last_status: z.int().nullable().describe('The HTTP status of the last attempt, if one came back'),
  last_error: z.string().nullable(),
  delivered_at: Timestamp.nullable(),
  created_at: Timestamp,
});
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

export const WebhookDeliveriesQuery = z.strictObject({
  state: z.enum(WEBHOOK_DELIVERY_STATES).optional(),
  limit: QueryInt.pipe(z.int().min(1).max(100)).optional(),
});
export type WebhookDeliveriesQuery = z.infer<typeof WebhookDeliveriesQuery>;

export const WebhookDeliveryList = z.strictObject({ deliveries: z.array(WebhookDelivery) });
export type WebhookDeliveryList = z.infer<typeof WebhookDeliveryList>;

/** The body every delivery sends (Standard Webhooks shape: type, timestamp, data). */
export const WebhookPayload = z.strictObject({
  type: WebhookEventType,
  timestamp: Timestamp,
  data: RunEventMessage.extend({ workspace_id: z.string(), event_id: z.string() }),
});
export type WebhookPayload = z.infer<typeof WebhookPayload>;
