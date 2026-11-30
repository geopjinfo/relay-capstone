import {
  ErrorBody,
  TriggerRequest,
  TriggerResponse,
  WebhookBody,
  WorkflowParams,
} from '@relay/contract';
import { z } from 'zod';
import type { RouteRegistrar } from '../app.js';
import type { TriggerController } from '../controllers/trigger-controller.js';
import { sendResult } from './send-result.js';
import { actorOf } from './auth-prehandler.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
};

/**
 * Node joins a repeated custom header into one `a, b` string, which can't match one secret.
 * The array case is only the declared type; it gets the same join so it can't match either.
 */
function joinedHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.length === 0 ? undefined : value.join(', ');
  return value;
}

/**
 * The Idempotency-Key header as the docs show it (REQ-229). The controller checks the shape, so
 * a bad key gets the same 400 with or without this schema; the schema is here for the document.
 * Loose, so declaring one header never strips the others.
 */
const IdempotencyHeaders = z.looseObject({
  'idempotency-key': z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      '1 to 255 visible ASCII characters (0x21-0x7E); anything else is a 400. The same key and body within 24 hours return the first run with `Idempotent-Replayed: true` and start nothing; the same key with another body is a 422 `idempotency_key_reused`.',
    ),
});

/**
 * `POST /workflows/{id}/trigger`: a platform route, behind the Bearer check (AC §2). With
 * Idempotency-Key off (always under graded) the schema is the v1 one, so the graded route set and
 * `openapi.json` don't change (D-284, D-317).
 */
export function manualTriggerRoutes(
  controller: TriggerController,
  opts: { readonly idempotencyKeys: boolean } = { idempotencyKeys: false },
): RouteRegistrar {
  const schema = opts.idempotencyKeys
    ? {
        tags: ['triggers'],
        description:
          'Starts a run. Send `Idempotency-Key` to make a retry safe: a replay answers 202 with the first run id and the response header `Idempotent-Replayed: true`.',
        params: WorkflowParams,
        headers: IdempotencyHeaders,
        body: TriggerRequest,
        response: { 202: TriggerResponse, ...errors, 422: ErrorBody },
      }
    : {
        tags: ['triggers'],
        params: WorkflowParams,
        body: TriggerRequest,
        response: { 202: TriggerResponse, ...errors },
      };
  return (app) => {
    app.post('/workflows/:workflowId/trigger', { schema }, async (req, reply) => {
      const actor = actorOf(req);
      return sendResult(
        reply,
        await controller.manual(
          req.params.workflowId,
          req.body.input,
          req.log,
          joinedHeader(req.headers['idempotency-key']),
          actor?.kind === 'session' ? actor.userId : undefined,
        ),
      );
    });
  };
}

/** `POST /hooks/{id}`: public, the workflow's `X-Relay-Secret` is the only credential (AC §2). */
export function webhookRoutes(controller: TriggerController): RouteRegistrar {
  return (app) => {
    app.post(
      '/hooks/:workflowId',
      {
        schema: {
          tags: ['triggers'],
          params: WorkflowParams,
          body: WebhookBody,
          response: { 202: TriggerResponse, 403: ErrorBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.webhook(
            req.params.workflowId,
            joinedHeader(req.headers['x-relay-secret']),
            req.body,
            req.log,
          ),
        ),
    );
  };
}
