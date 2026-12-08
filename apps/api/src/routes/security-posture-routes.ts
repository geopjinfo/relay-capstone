import { z } from 'zod';
import {
  AcceptRiskRequest,
  ErrorBody,
  SecurityAcceptance,
  SecurityAcceptanceList,
  SecurityPostureResponse,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type {
  SecurityAcceptanceController,
  SecurityPostureController,
} from '../controllers/security-posture-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const errors = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/**
 * Accepted risks (REQ-602), production only. Reading needs what the page needs; accepting and
 * revoking need `settings:manage`, an owner's or admin's.
 */
export function securityAcceptanceRoutes(controller: SecurityAcceptanceController): RouteRegistrar {
  return (app) => {
    app.get(
      '/security/acceptances',
      {
        schema: {
          tags: ['security'],
          description: 'Every live acceptance of a security warning, oldest first.',
          response: { 200: SecurityAcceptanceList, ...errors },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.post(
      '/security/acceptances',
      {
        schema: {
          tags: ['security'],
          description:
            'Accepts a warning the security page raises now, with a reason and an optional ' +
            'review date. 201 for a new acceptance; 200 with the one on file when it is already ' +
            'accepted. A warning the page does not raise is 404.',
          body: AcceptRiskRequest,
          response: {
            200: SecurityAcceptance,
            201: SecurityAcceptance,
            400: ErrorBody,
            404: ErrorBody,
            ...errors,
          },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.accept(req.body, auditSourceFor(req))),
    );
    app.post(
      '/security/acceptances/:acceptanceId/revoke',
      {
        schema: {
          tags: ['security'],
          description: 'Revokes a live acceptance, so its warning shows again.',
          params: z.strictObject({ acceptanceId: z.string().min(1).max(100) }),
          response: { 200: SecurityAcceptance, 404: ErrorBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.revoke(req.params.acceptanceId, auditSourceFor(req))),
    );
  };
}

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
