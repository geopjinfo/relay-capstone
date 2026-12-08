import {
  ErrorBody,
  NoBody,
  TestCase,
  TestCaseList,
  TestCaseParams,
  TestCaseRunResponse,
  TestCaseWrite,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { TestCaseController } from '../controllers/test-case-controller.js';
import { auditSourceFor } from './audit-source.js';
import { TEST_CASE_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const reads = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};
const writes = { ...reads, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody };

/**
 * Saved workflow test cases (REQ-337). Production profile only. A case is the same JSON as a
 * `relay/tests/<workflowId>/<name>.json` file; nothing that runs reads it.
 */
export function testCaseRoutes(controller: TestCaseController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/test-cases',
      {
        schema: {
          tags: ['builder'],
          description: "The workflow's saved test cases, by name.",
          params: WorkflowParams,
          response: { 200: TestCaseList, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/test-cases/:name',
      {
        bodyLimit: TEST_CASE_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            'Creates or replaces a test case: fixtures for the simulator plus an optional `expect`. Send the revision you read to replace only that one, or 0 to create only.',
          params: TestCaseParams,
          body: TestCaseWrite,
          response: { 200: TestCase, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.save(
            req.params.workflowId,
            req.params.name,
            req.body,
            auditSourceFor(req),
          ),
        ),
    );
    app.delete(
      '/workflows/:workflowId/test-cases/:name',
      {
        schema: {
          tags: ['builder'],
          params: TestCaseParams,
          response: { 204: NoBody, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.remove(req.params.workflowId, req.params.name)),
    );
    app.post(
      '/workflows/:workflowId/test-cases/run',
      {
        schema: {
          tags: ['builder'],
          description:
            "Simulates every saved case against the workflow's stored definition and checks each case's `expect`. Nothing is sent and nothing is stored.",
          params: WorkflowParams,
          response: { 200: TestCaseRunResponse, ...reads, 422: ErrorBody, 429: ErrorBody },
        },
      },
      async (req, reply) => sendResult(reply, await controller.run(req.params.workflowId, req.log)),
    );
  };
}
