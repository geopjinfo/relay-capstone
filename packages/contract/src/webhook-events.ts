import * as z from 'zod/mini';

/** Run transitions an outbound endpoint can subscribe to. */
export const RUN_EVENT_TYPES = [
  'run.queued',
  'run.running',
  'run.waiting_approval',
  'run.succeeded',
  'run.failed',
  'run.cancelled',
] as const;

/** A day's AI spend flagged as far above its usual (REQ-598). */
export const SPEND_ANOMALY_EVENT_TYPE = 'ai.spend_anomaly';

/** An ai step's repaired and schema-failed share rose on one day (REQ-376). */
export const AI_DRIFT_EVENT_TYPE = 'ai.health_drift';
/** One declared enum value of an ai step's output took a much larger share of one day (D-1930). */
export const AI_ENUM_DRIFT_EVENT_TYPE = 'ai.enum_drift';
/** The last week's AI spend digest (REQ-599). */
export const SPEND_DIGEST_EVENT_TYPE = 'ai.spend_digest';

/** Everything an outbound endpoint can subscribe to. */
export const WEBHOOK_EVENT_TYPES = [
  ...RUN_EVENT_TYPES,
  SPEND_ANOMALY_EVENT_TYPE,
  AI_DRIFT_EVENT_TYPE,
  AI_ENUM_DRIFT_EVENT_TYPE,
  SPEND_DIGEST_EVENT_TYPE,
] as const;

export const WebhookEventType = z.enum(WEBHOOK_EVENT_TYPES);
export type WebhookEventType = z.infer<typeof WebhookEventType>;
export const RunEventType = z.enum(RUN_EVENT_TYPES);
export type RunEventType = z.infer<typeof RunEventType>;

// One plain address, the rule send_email applies (REQ-626): no display name, list or whitespace.
// Here, in the console's Zod Mini subpath, so the console checks with the api's own rule.
const EMAIL_ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** An email channel's destination (REQ-463): `mailto:` and one plain address, nothing else. */
export const isMailtoUrl = (v: string): boolean =>
  v.startsWith('mailto:') && v.length <= 7 + 254 && EMAIL_ADDRESS.test(v.slice(7));
