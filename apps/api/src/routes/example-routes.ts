import {
  ErrorBody,
  ExampleList,
  ExampleLoadResponse,
  ExampleRemoveResponse,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ExampleController } from '../controllers/example-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const reads = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** Example workflows (REQ-346). Production profile with RELAY_EXAMPLES only. */
export function exampleRoutes(controller: ExampleController): RouteRegistrar {
  return (app) => {
    app.get(
      '/examples',
      {
        schema: {
          tags: ['workflows'],
          description: 'The example workflows loaded in this workspace, oldest first.',
          response: { 200: ExampleList, ...reads },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.post(
      '/examples',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Loads the example workflows as drafts tagged Example. A template already loaded ' +
            'here is skipped, so calling it twice adds nothing.',
          response: { 200: ExampleLoadResponse, ...reads, 409: ErrorBody },
        },
      },
      async (req, reply) => sendResult(reply, await controller.load(req.log, auditSourceFor(req))),
    );
    app.delete(
      '/examples',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Removes every example that is still the untouched draft it was loaded as. One that ' +
            'was published, ran, was edited or carries settings is kept, with the reason. Each ' +
            'removal commits on its own, so a failed call can be repeated.',
          response: { 200: ExampleRemoveResponse, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.removeAll(req.log, auditSourceFor(req))),
    );
  };
}
