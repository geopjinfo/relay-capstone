import {
  ErrorBody,
  SupportGrant,
  SupportGrantList,
  SupportGrantParams,
  SupportGrantRequest,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { SupportAccessController } from '../controllers/support-access-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;
const tags = ['support-access'];

/**
 * The org's support-access grants (REQ-781, D-2193), multi mode only: an org owner or admin lets
 * the platform operator read the org for a bounded time, and can end it early.
 */
export function supportAccessRoutes(controller: SupportAccessController): RouteRegistrar {
  return (app) => {
    app.get(
      '/support-access',
      {
        schema: {
          tags,
          description: "The organization's active support-access grants.",
          response: { 200: SupportGrantList, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(auditSourceFor(req))),
    );
    app.post(
      '/support-access',
      {
        schema: {
          tags,
          description:
            'Grants the platform operator read-only access to the organization for up to 7 days.',
          body: SupportGrantRequest,
          response: { 201: SupportGrant, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.grant(req.body.hours, auditSourceFor(req))),
    );
    app.post(
      '/support-access/:grantId/revoke',
      {
        schema: {
          tags,
          description: 'Ends an active support-access grant now.',
          params: SupportGrantParams,
          response: { 200: SupportGrant, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.revoke(req.params.grantId, auditSourceFor(req))),
    );
  };
}
