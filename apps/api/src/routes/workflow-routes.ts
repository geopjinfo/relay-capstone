import {
  ErrorBody,
  NoBody,
  Workflow,
  WorkflowDefinition,
  WorkflowList,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { WorkflowController } from '../controllers/workflow-controller.js';
import { sendResult } from './send-result.js';

// Every route can also get the shell's 500 and the database's or the drain's 503.
const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };
const writes = { ...reads, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody, 422: ErrorBody };

/** Draft and publish lifecycle (AC §1, REQ-002). Platform routes: behind the Bearer check. */
export function workflowRoutes(controller: WorkflowController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows',
      { schema: { tags: ['workflows'], response: { 200: WorkflowList, ...always } } },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/workflows/:workflowId',
      {
        schema: {
          tags: ['workflows'],
          params: WorkflowParams,
          response: { 200: Workflow, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.workflowId)),
    );
    app.post(
      '/workflows',
      {
        schema: {
          tags: ['workflows'],
          body: WorkflowDefinition,
          response: { 201: Workflow, ...writes },
        },
      },
      async (req, reply) => sendResult(reply, await controller.create(req.body, req.log)),
    );
    app.put(
      '/workflows/:workflowId',
      {
        schema: {
          tags: ['workflows'],
          params: WorkflowParams,
          body: WorkflowDefinition,
          response: { 200: Workflow, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.update(req.params.workflowId, req.body, req.log)),
    );
    app.post(
      '/workflows/:workflowId/publish',
      {
        schema: {
          tags: ['workflows'],
          params: WorkflowParams,
          body: NoBody,
          response: { 200: Workflow, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.publish(req.params.workflowId, req.log)),
    );
  };
}
