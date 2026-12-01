import { ErrorBody, RetentionSettings } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { RetentionController } from '../controllers/retention-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;

/**
 * A workspace's run retention (REQ-267, D-328). Production profile with RELAY_RETENTION on only,
 * admins only. The retention job deletes finished runs older than the setting, with their steps
 * and approvals; audit events are kept by their own rule.
 */
export function retentionRoutes(controller: RetentionController): RouteRegistrar {
  return (app) => {
    app.get(
      '/settings/retention',
      {
        schema: {
          tags: ['settings'],
          description: 'How many days a finished run is kept; null keeps every run.',
          response: { 200: RetentionSettings, ...ERRORS },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.get()),
    );
    app.put(
      '/settings/retention',
      {
        schema: {
          tags: ['settings'],
          description:
            'Sets how many days a finished run is kept. Older finished runs are deleted, with ' +
            'their steps and approvals, by the next retention pass; this cannot be undone.',
          body: RetentionSettings,
          response: { 200: RetentionSettings, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.put(req.body, req.log, auditSourceFor(req))),
    );
  };
}
