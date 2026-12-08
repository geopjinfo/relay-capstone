import { ErrorBody, SecurityPostureResponse } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { SecurityPostureController } from '../controllers/security-posture-controller.js';
import { sendResult } from './send-result.js';

/**
 * The security page's read (REQ-600), production profile only, so the graded route set and
 * OpenAPI stay v1's. Owners and admins only: it names keys, secrets and members.
 */
export function securityPostureRoutes(controller: SecurityPostureController): RouteRegistrar {
  return (app) => {
    app.get(
      '/security/posture',
      {
        schema: {
          tags: ['security'],
          description:
            'Security warnings computed from data Relay already holds, each with a severity and ' +
            'the console page that fixes it, plus recent refused sign-ins and audit highlights.',
          response: {
            200: SecurityPostureResponse,
            401: ErrorBody,
            403: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.read()),
    );
  };
}
