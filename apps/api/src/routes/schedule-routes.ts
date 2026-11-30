import { ErrorBody, NoBody, Schedule, WorkflowParams } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ScheduleController } from '../controllers/schedule-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const reads = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/**
 * A workflow's schedule (REQ-233). Production profile with RELAY_SCHEDULES only, so the graded
 * route set and OpenAPI stay v1's. The schedule itself comes from publish; these read it and
 * pause or resume it.
 */
export function scheduleRoutes(controller: ScheduleController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/schedule',
      {
        schema: {
          tags: ['schedules'],
          description: "The published schedule trigger's state: next and last fire, paused or not.",
          params: WorkflowParams,
          response: { 200: Schedule, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.workflowId)),
    );
    app.post(
      '/workflows/:workflowId/schedule/pause',
      {
        schema: {
          tags: ['schedules'],
          description: 'Stops firing until resumed. A publish keeps the pause.',
          params: WorkflowParams,
          body: NoBody,
          response: { 200: Schedule, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.pause(req.params.workflowId, req.log, auditSourceFor(req)),
        ),
    );
    app.post(
      '/workflows/:workflowId/schedule/resume',
      {
        schema: {
          tags: ['schedules'],
          description:
            'Fires again from the next occurrence after now; occurrences missed while paused are not caught up.',
          params: WorkflowParams,
          body: NoBody,
          response: { 200: Schedule, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.resume(req.params.workflowId, req.log, auditSourceFor(req)),
        ),
    );
  };
}
