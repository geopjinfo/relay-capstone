import {
  ErrorBody,
  TriggerRequest,
  TriggerResponse,
  WebhookBody,
  WorkflowParams,
} from '@relay/contract';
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
function secretHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.length === 0 ? undefined : value.join(', ');
  return value;
}

/** `POST /workflows/{id}/trigger`: a platform route, behind the Bearer check (AC §2). */
export function manualTriggerRoutes(controller: TriggerController): RouteRegistrar {
  return (app) => {
    app.post(
      '/workflows/:workflowId/trigger',
      {
        schema: {
          tags: ['triggers'],
          params: WorkflowParams,
          body: TriggerRequest,
          response: { 202: TriggerResponse, ...errors },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        return sendResult(
          reply,
          await controller.manual(
            req.params.workflowId,
            req.body.input,
            req.log,
            actor?.kind === 'session' ? actor.userId : undefined,
          ),
        );
      },
    );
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
            secretHeader(req.headers['x-relay-secret']),
            req.body,
            req.log,
          ),
        ),
    );
  };
}
