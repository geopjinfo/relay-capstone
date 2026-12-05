import {
  CompleteWaitpointRequest,
  ErrorBody,
  WaitEventRequest,
  WaitEventResponse,
  Waitpoint,
  WaitpointParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { WaitpointController } from '../controllers/waitpoint-controller.js';
import { auditSourceFor } from './audit-source.js';
import { WAIT_EVENT_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

/**
 * wait_event delivery (REQ-284, D-1192): by event name and key to every run waiting on it, or to
 * one waitpoint by id. Production only, and only when the extension catalog has wait_event.
 */
export function waitpointRoutes(controller: WaitpointController): RouteRegistrar {
  return (app) => {
    app.post(
      '/wait-events',
      {
        bodyLimit: WAIT_EVENT_BODY_BYTES,
        schema: {
          tags: ['runs'],
          body: WaitEventRequest,
          response: { 200: WaitEventResponse, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.deliver(req.body, req.log, auditSourceFor(req))),
    );
    app.post(
      '/waitpoints/:waitpointId/complete',
      {
        bodyLimit: WAIT_EVENT_BODY_BYTES,
        schema: {
          tags: ['runs'],
          params: WaitpointParams,
          body: CompleteWaitpointRequest,
          response: { 200: Waitpoint, 404: ErrorBody, 409: ErrorBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.complete(req.params.waitpointId, req.body, req.log, auditSourceFor(req)),
        ),
    );
  };
}
