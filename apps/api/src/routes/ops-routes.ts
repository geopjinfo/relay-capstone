import { z } from 'zod';
import { ErrorBody, FlagsResponse } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { OpsController } from '../controllers/ops-controller.js';
import { can } from '../lib/permissions.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

export const HealthResponse = z.strictObject({ status: z.literal('ok') });
export const ReadyResponse = z.strictObject({ status: z.literal('ready') });

/** `/health` is liveness only and never touches the database (REQ-046); `/ready` does (REQ-069). */
export function opsRoutes(controller: OpsController): RouteRegistrar {
  return (app) => {
    app.get('/health', { schema: { response: { 200: HealthResponse } } }, () => ({
      status: 'ok' as const,
    }));
    app.get(
      '/ready',
      { schema: { response: { 200: ReadyResponse, 503: ErrorBody } } },
      async (req, reply) => {
        return sendResult(reply, await controller.ready(req.log));
      },
    );
  };
}

/**
 * Behind the Bearer check: flag values describe the deployment, so they stay off the public
 * `/health` and `/ready` (REQ-201).
 */
export function opsFlagsRoutes(controller: OpsController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ops/flags',
      {
        schema: {
          tags: ['ops'],
          description:
            "This api process's RELAY_PROFILE and every feature flag it reads, with each value " +
            'and whether it came from the env or the profile default.',
          response: { 200: FlagsResponse, 401: ErrorBody, 500: ErrorBody, 503: ErrorBody },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        if (
          actor?.kind === 'session' &&
          can(actor, 'data:manage', { workspaceId: actor.workspaceId })
        )
          void reply.header('x-relay-workspace-admin', 'true');
        return sendResult(reply, controller.flags());
      },
    );
  };
}
