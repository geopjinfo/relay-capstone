import { z } from 'zod';
import { ErrorBody, FlagsResponse, SystemHealth } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { HealthController, OpsController } from '../controllers/ops-controller.js';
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
      async (_req, reply) => sendResult(reply, controller.flags()),
    );
  };
}

/**
 * System health (REQ-375, D-1262): production only, behind the platform hook. Instance-wide
 * counts and versions for `relay doctor` and the console; no workspace data beyond the
 * caller's own retention backlog.
 */
export function opsHealthRoutes(controller: HealthController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ops/health',
      {
        schema: {
          tags: ['ops'],
          description:
            'Checks the clock against the database, leases, the due queue, run retention, ' +
            'migrations and the live workers. Each check is ok, warn, fail or off; the top ' +
            'status is the worst of them.',
          response: {
            200: SystemHealth,
            401: ErrorBody,
            403: ErrorBody,
            429: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.health()),
    );
  };
}
