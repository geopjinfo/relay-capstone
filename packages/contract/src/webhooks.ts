import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';
import { RunEventMessage } from './events.js';
import { parseTeamsBotUrl } from './teams.js';
import type { RunStatus } from './runs.js';
import { SpendDigestWebhookPayload } from './ai-insights.js';
import { SpendAnomalyWebhookPayload } from './ai-spend-anomalies.js';
import { AiDriftWebhookPayload, AiEnumDriftWebhookPayload } from './ai-health.js';
import {
  isMailtoUrl,
  RunEventType,
  WEBHOOK_EVENT_TYPES,
  WebhookEventType,
} from './webhook-events.js';

// Outbound webhooks (REQ-237, REQ-467): production profile routes.

export {
  isMailtoUrl,
  RUN_EVENT_TYPES,
  RunEventType,
  SPEND_ANOMALY_EVENT_TYPE,
  AI_DRIFT_EVENT_TYPE,
  AI_ENUM_DRIFT_EVENT_TYPE,
  SPEND_DIGEST_EVENT_TYPE,
  WEBHOOK_EVENT_TYPES,
  WebhookEventType,
} from './webhook-events.js';

/** The event type a run status change is delivered as. */
export const eventTypeOf = (status: RunStatus): RunEventType => `run.${status}`;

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

/** An http(s) URL, or for an email channel a `mailto:` address. The kind decides which. */
const EndpointUrl = z.union([
  WebhookUrl,
  z.string().refine(isMailtoUrl, 'must be mailto: and one plain email address'),
]);

/**
 * What an endpoint receives (REQ-440): `standard` is the signed Standard Webhooks body; `slack`
 * and `teams` are notification channels that get a chat message rendered from the same event;
 * `email` sends that message as an email through the worker's transport (REQ-463); `teams_bot`
 * posts it into a Teams conversation through Relay's registered bot, with Approve and Reject on a
 * pending approval (REQ-462).
 */
export const WEBHOOK_KINDS = ['standard', 'slack', 'teams', 'email', 'teams_bot'] as const;
export const WebhookKind = z.enum(WEBHOOK_KINDS);
export type WebhookKind = z.infer<typeof WebhookKind>;

/** Event type of a test delivery (`POST /webhooks/{id}/test`); never derived from the feed. */
export const TEST_EVENT_TYPE = 'notification.test';

/** A chat incoming-webhook URL is itself the credential: https only, shown by origin only. */
export const isChatKind = (kind: WebhookKind): boolean => kind === 'slack' || kind === 'teams';

/** `POST /webhooks`. */
export const CreateWebhookRequest = z
  .strictObject({
    kind: WebhookKind.optional().describe(
      "standard (default): signed Standard Webhooks JSON. slack or teams: a chat message to that incoming webhook URL. email: the same message as an email to a mailto: address. teams_bot: the message posted by Relay's Teams bot to a conversation it is installed in, at that conversation's Bot Connector URL (needs RELAY_TEAMS_APPROVALS)",
    ),
    url: EndpointUrl,
    description: z.string().trim().max(200).optional(),
    event_types: z.array(WebhookEventType).min(1).max(WEBHOOK_EVENT_TYPES.length),
    workflow_id: z.string().min(1).max(100).nullish().describe('Only runs of this workflow'),
  })
  .refine((v) => v.kind === undefined || !isChatKind(v.kind) || v.url.startsWith('https://'), {
    error: 'a slack or teams URL must use https',
    path: ['url'],
  })
  .refine((v) => (v.kind === 'email') === isMailtoUrl(v.url), {
    error: 'an email channel takes a mailto: address, and only an email channel does',
    path: ['url'],
  })
  .refine((v) => v.kind !== 'teams_bot' || parseTeamsBotUrl(v.url) !== null, {
    error: "a teams_bot URL is a conversation's Bot Connector activities URL",
    path: ['url'],
  });
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequest>;

/** `PATCH /webhooks/{webhookId}`: any of these; `enabled: true` also clears an auto-disable. */
export const UpdateWebhookRequest = z
  .strictObject({
    url: EndpointUrl.optional(),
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
  kind: WebhookKind,
  url: z
    .string()
    .describe(
      'For slack, teams and teams_bot, only the origin and `/…`: the full URL is the credential or names the chat. For email, the mailto: address',
    ),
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
  last_status: z
    .int()
    .nullable()
    .describe(
      'The HTTP status of the last attempt, if one came back; for an email channel, the transport status (an HTTP status for Resend, an SMTP reply code for SMTP)',
    ),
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

/**
 * Why a run.waiting_approval delivery was sent again for a gate still waiting (REQ-488): a
 * reminder, numbered from 1, or the gate's escalation to its backup approvers.
 */
export const ApprovalNotice = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('reminder'), number: z.int().min(1) }),
  z.strictObject({ kind: z.literal('escalated') }),
]);
export type ApprovalNotice = z.infer<typeof ApprovalNotice>;

/** The body a run event delivery sends (Standard Webhooks shape: type, timestamp, data). */
export const WebhookPayload = z.strictObject({
  type: RunEventType,
  timestamp: Timestamp,
  data: RunEventMessage.extend({
    workspace_id: z.string(),
    event_id: z.string(),
    notice: ApprovalNotice.optional().describe(
      'Only on a repeat of run.waiting_approval for a gate that is still waiting',
    ),
  }),
});
export type WebhookPayload = z.infer<typeof WebhookPayload>;

/** The body a test send delivers to a `standard` endpoint; chat kinds get it rendered (REQ-440). */
export const WebhookTestPayload = z.strictObject({
  type: z.literal(TEST_EVENT_TYPE),
  timestamp: Timestamp,
  data: z.strictObject({ workspace_id: z.string(), webhook_id: z.string() }),
});
export type WebhookTestPayload = z.infer<typeof WebhookTestPayload>;

/** Every body a `standard` endpoint can receive: a run event, a spend flag or digest, or a test send. */
export const OutboundWebhookBody = z.union([
  WebhookPayload,
  SpendAnomalyWebhookPayload,
  AiDriftWebhookPayload,
  AiEnumDriftWebhookPayload,
  SpendDigestWebhookPayload,
  WebhookTestPayload,
]);
export type OutboundWebhookBody = z.infer<typeof OutboundWebhookBody>;
