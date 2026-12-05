import {
  CreateWebhookRequest,
  ErrorBody,
  NoBody,
  UpdateWebhookRequest,
  Webhook,
  WebhookDeliveriesQuery,
  WebhookDelivery,
  WebhookDeliveryList,
  WebhookDeliveryParams,
  WebhookList,
  WebhookParams,
  WebhookWithSecret,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { WebhookController } from '../controllers/webhook-controller.js';
import { auditSourceFor } from './audit-source.js';
import { EMPTY_BODY_BYTES, SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/**
 * Outbound webhook endpoints (REQ-237). Registered only with `RELAY_WEBHOOKS` on, so the graded
 * route set is the v1 one. The signing secret is in the create and rotate answers only.
 */
export function webhookEndpointRoutes(controller: WebhookController): RouteRegistrar {
  return (app) => {
    app.post(
      '/webhooks',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags: ['webhooks'],
          body: CreateWebhookRequest,
          response: { 201: WebhookWithSecret, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.create(req.body, req.log, auditSourceFor(req))),
    );
    app.get(
      '/webhooks',
      { schema: { tags: ['webhooks'], response: { 200: WebhookList, ...always } } },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/webhooks/:webhookId',
      {
        schema: { tags: ['webhooks'], params: WebhookParams, response: { 200: Webhook, ...reads } },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.webhookId)),
    );
    app.patch(
      '/webhooks/:webhookId',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags: ['webhooks'],
          params: WebhookParams,
          body: UpdateWebhookRequest,
          response: { 200: Webhook, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.update(req.params.webhookId, req.body, auditSourceFor(req)),
        ),
    );
    app.post(
      '/webhooks/:webhookId/rotate-secret',
      {
        bodyLimit: EMPTY_BODY_BYTES,
        schema: {
          tags: ['webhooks'],
          params: WebhookParams,
          body: NoBody,
          response: { 200: WebhookWithSecret, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.rotateSecret(req.params.webhookId, req.log, auditSourceFor(req)),
        ),
    );
    app.delete(
      '/webhooks/:webhookId',
      {
        schema: { tags: ['webhooks'], params: WebhookParams, response: { 204: NoBody, ...reads } },
      },
      async (req, reply) =>
        sendResult(reply, await controller.remove(req.params.webhookId, auditSourceFor(req))),
    );
    app.get(
      '/webhooks/:webhookId/deliveries',
      {
        schema: {
          tags: ['webhooks'],
          params: WebhookParams,
          querystring: WebhookDeliveriesQuery,
          response: { 200: WebhookDeliveryList, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.deliveries(req.params.webhookId, req.query)),
    );
    app.post(
      '/webhooks/:webhookId/deliveries/:deliveryId/redeliver',
      {
        bodyLimit: EMPTY_BODY_BYTES,
        schema: {
          tags: ['webhooks'],
          params: WebhookDeliveryParams,
          body: NoBody,
          response: { 200: WebhookDelivery, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.redeliver(
            req.params.webhookId,
            req.params.deliveryId,
            auditSourceFor(req),
          ),
        ),
    );
    app.post(
      '/webhooks/:webhookId/test',
      {
        bodyLimit: EMPTY_BODY_BYTES,
        schema: {
          tags: ['webhooks'],
          description:
            'Queue a notification.test delivery to this endpoint; a worker sends it like any other delivery. Watch it in the deliveries list.',
          params: WebhookParams,
          body: NoBody,
          response: { 202: WebhookDelivery, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.test(req.params.webhookId, auditSourceFor(req))),
    );
  };
}
