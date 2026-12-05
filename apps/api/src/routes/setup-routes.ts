import { ErrorBody, SetupResponse, SetupWrite } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { createSetupController } from '../controllers/setup-controller.js';
import { actorOf } from './auth-prehandler.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const path = '/workspace/setup';
const tags = ['settings'];
const errors = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

export function setupRoutes(controller: ReturnType<typeof createSetupController>): RouteRegistrar {
  return (app) => {
    app.get(
      path,
      {
        schema: {
          tags,
          description: 'Read the workspace name. Owners also see first-run setup progress.',
          response: { 200: SetupResponse, ...errors },
        },
      },
      async (req, reply) => {
        void reply.header('cache-control', 'private, no-store');
        return sendResult(reply, await controller.get(actorOf(req)));
      },
    );
    app.put(
      path,
      {
        bodyLimit: 1_024,
        schema: {
          tags,
          description:
            'Advance, skip, or resume first-run setup as a workspace owner. Cookie sessions require x-relay-csrf: 1.',
          body: SetupWrite,
          response: {
            200: SetupResponse,
            400: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            ...errors,
          },
        },
      },
      async (req, reply) => {
        void reply.header('cache-control', 'private, no-store');
        return sendResult(
          reply,
          await controller.put(req.body, actorOf(req), auditSourceFor(req), req.log),
        );
      },
    );
  };
}
