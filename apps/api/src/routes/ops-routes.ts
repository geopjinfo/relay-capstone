import { z } from 'zod';
import { ErrorBody } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { OpsController } from '../controllers/ops-controller.js';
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
