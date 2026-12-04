import * as z from 'zod/mini';

/** Run transitions an outbound endpoint can subscribe to. */
export const WEBHOOK_EVENT_TYPES = [
  'run.queued',
  'run.running',
  'run.waiting_approval',
  'run.succeeded',
  'run.failed',
  'run.cancelled',
] as const;

export const WebhookEventType = z.enum(WEBHOOK_EVENT_TYPES);
export type WebhookEventType = z.infer<typeof WebhookEventType>;
