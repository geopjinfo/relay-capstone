import {
  ErrorBody,
  IntakeHoldReleased,
  IntakeHoldRequest,
  IntakeHoldState,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { IntakeHoldController } from '../controllers/intake-hold-controller.js';
import { auditSourceFor } from './audit-source.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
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
 * Intake hold (REQ-385, RELAY_INTAKE_HOLD), production profile only. While a workflow is held,
 * its triggers still answer 202, but each new run waits unclaimed until the hold is released;
 * runs that already started go on.
 */
export function intakeHoldRoutes(controller: IntakeHoldController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/intake-hold',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Whether the workflow is held, by whom and why, and how many runs wait on it (counted up to RELAY_MAX_HELD_RUNS).',
          params: WorkflowParams,
          response: { 200: IntakeHoldState, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/intake-hold',
      {
        // A 200-character reason can pass 1 KiB once escaped as \uXXXX.
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags: ['workflows'],
          description:
            "Holds the workflow's intake: runs already queued that never started, and every run triggered from now on, wait unclaimed until the hold is released. Runs that started go on. Holding again keeps the first hold and parks any run queued since. While held, a manual trigger, hook, re-run or recovery is refused with 503 queue_full once RELAY_MAX_HELD_RUNS runs wait; schedules, failure handlers and sub-workflow children are never refused.",
          params: WorkflowParams,
          body: IntakeHoldRequest,
          response: { 200: IntakeHoldState, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.place(
            req.params.workflowId,
            req.body.reason,
            auditSourceFor(req),
            req.log,
          ),
        ),
    );
    app.delete(
      '/workflows/:workflowId/intake-hold',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Releases the hold: every held run goes back to the queue in its original order, ahead of newer work, and gets a full queue TTL from now. 404 when there is no hold and no held run.',
          params: WorkflowParams,
          response: { 200: IntakeHoldReleased, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.release(req.params.workflowId, auditSourceFor(req), req.log),
        ),
    );
  };
}
