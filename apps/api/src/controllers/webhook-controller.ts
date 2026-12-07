import type {
  CreateWebhookRequest,
  ErrorBody,
  UpdateWebhookRequest,
  Webhook,
  WebhookDeliveriesQuery,
  WebhookDelivery,
  WebhookDeliveryList,
  WebhookList,
  WebhookWithSecret,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type {
  WebhookDeliveryView,
  WebhookService,
  WebhookView,
} from '../services/webhook-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface WebhookController {
  create(
    body: CreateWebhookRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<WebhookWithSecret | ErrorBody>>;
  list(): Promise<HttpResult<WebhookList | ErrorBody>>;
  get(id: string): Promise<HttpResult<Webhook | ErrorBody>>;
  update(
    id: string,
    body: UpdateWebhookRequest,
    source: AuditSource,
  ): Promise<HttpResult<Webhook | ErrorBody>>;
  rotateSecret(
    id: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<WebhookWithSecret | ErrorBody>>;
  remove(id: string, source: AuditSource): Promise<HttpResult<null | ErrorBody>>;
  deliveries(
    id: string,
    query: WebhookDeliveriesQuery,
  ): Promise<HttpResult<WebhookDeliveryList | ErrorBody>>;
  redeliver(
    id: string,
    deliveryId: string,
    source: AuditSource,
  ): Promise<HttpResult<WebhookDelivery | ErrorBody>>;
  test(id: string, source: AuditSource): Promise<HttpResult<WebhookDelivery | ErrorBody>>;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** A chat webhook URL is the credential and a bot's names a chat, so only the origin is shown. */
const shownUrl = (w: WebhookView): string =>
  w.kind === 'slack' || w.kind === 'teams' || w.kind === 'teams_bot'
    ? `${URL.parse(w.url)?.origin ?? ''}/…`
    : w.url;

function toWire(w: WebhookView): Webhook {
  return {
    id: w.id,
    kind: w.kind,
    url: shownUrl(w),
    description: w.description,
    event_types: [...w.eventTypes],
    workflow_id: w.workflowId,
    enabled: w.disabledAt === null,
    disabled_reason: w.disabledReason,
    failing_since: iso(w.failingSince),
    secret_version: w.secretVersion,
    created_at: w.createdAt.toISOString(),
    updated_at: w.updatedAt.toISOString(),
  };
}

function deliveryToWire(d: WebhookDeliveryView): WebhookDelivery {
  return {
    id: d.id,
    event_type: d.eventType,
    event_id: d.eventId,
    state: d.state,
    attempts: d.attempts,
    next_attempt_at: d.state === 'pending' ? iso(d.nextAttemptAt) : null,
    last_attempt_at: iso(d.lastAttemptAt),
    last_status: d.lastStatus,
    last_error: d.lastError,
    delivered_at: iso(d.deliveredAt),
    created_at: d.createdAt.toISOString(),
  };
}

const KEY_HINT =
  "workspace key can't be unwrapped or wrapped: check RELAY_SECRETS_KEK, RELAY_SECRETS_KEK_PREVIOUS and the key service";

export function createWebhookController(service: WebhookService): WebhookController {
  return {
    async create(body, log, source) {
      const res = await service.create(
        {
          kind: body.kind ?? 'standard',
          url: body.url,
          description: body.description ?? '',
          eventTypes: [...new Set(body.event_types)],
          workflowId: body.workflow_id ?? null,
        },
        source,
      );
      if (!res.ok) {
        if (res.error.code === 'secrets_unavailable') log.error({}, KEY_HINT);
        return toErrorResult(res.error);
      }
      // The id only: never the secret, and not the URL, whose path can carry a token.
      log.info({ webhook_id: res.value.webhook.id }, 'webhook endpoint created');
      return {
        status: SUCCESS_STATUS.createWebhook,
        body: { ...toWire(res.value.webhook), secret: res.value.secret },
      };
    },
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listWebhooks, body: { webhooks: res.value.map(toWire) } };
    },
    async get(id) {
      const res = await service.get(id);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getWebhook, body: toWire(res.value) };
    },
    async update(id, body, source) {
      const res = await service.update(
        id,
        {
          ...(body.url === undefined ? {} : { url: body.url }),
          ...(body.description === undefined ? {} : { description: body.description }),
          ...(body.event_types === undefined ? {} : { eventTypes: [...new Set(body.event_types)] }),
          ...(body.workflow_id === undefined ? {} : { workflowId: body.workflow_id }),
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        },
        source,
      );
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.updateWebhook, body: toWire(res.value) };
    },
    async rotateSecret(id, log, source) {
      const res = await service.rotateSecret(id, source);
      if (!res.ok) {
        if (res.error.code === 'secrets_unavailable') log.error({ webhook_id: id }, KEY_HINT);
        return toErrorResult(res.error);
      }
      log.info(
        { webhook_id: id, secret_version: res.value.webhook.secretVersion },
        'webhook secret rotated',
      );
      return {
        status: SUCCESS_STATUS.rotateWebhookSecret,
        body: { ...toWire(res.value.webhook), secret: res.value.secret },
      };
    },
    async remove(id, source) {
      const res = await service.remove(id, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.deleteWebhook, body: null };
    },
    async deliveries(id, query) {
      const res = await service.deliveries(id, {
        ...(query.state === undefined ? {} : { state: query.state }),
        limit: query.limit ?? 50,
      });
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listWebhookDeliveries,
        body: { deliveries: res.value.map(deliveryToWire) },
      };
    },
    async redeliver(id, deliveryId, source) {
      const res = await service.redeliver(id, deliveryId, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.redeliverWebhook, body: deliveryToWire(res.value) };
    },
    async test(id, source) {
      const res = await service.test(id, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.testWebhook, body: deliveryToWire(res.value) };
    },
  };
}
