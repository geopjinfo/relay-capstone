import { z } from 'zod';
import {
  AuditEventList,
  AuditEventListQuery,
  AuditExportQuery,
  AuditVerifyQuery,
  AuditVerifyResult,
  ErrorBody,
  OrgAuditEventList,
  OrgAuditEventListQuery,
  OrgAuditExportQuery,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { AuditController } from '../controllers/audit-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

/**
 * The audit trail's read API (REQ-215b), production profile only, so the graded route set and
 * OpenAPI stay v1's. `audit:read` is admin and owner only, and no API key may call it.
 */
export function auditRoutes(controller: AuditController): RouteRegistrar {
  return (app) => {
    app.get(
      '/audit-events',
      {
        schema: {
          tags: ['audit'],
          description: 'Audit events, newest first, filtered and paged by cursor.',
          querystring: AuditEventListQuery,
          response: { 200: AuditEventList, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.query)),
    );
    app.get(
      '/audit-events/verify',
      {
        schema: {
          tags: ['audit'],
          description:
            "Rehashes the sealed chain over a time range's events and names the first seal that fails.",
          querystring: AuditVerifyQuery,
          response: { 200: AuditVerifyResult, 422: ErrorBody, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.verify(req.query)),
    );
    app.get(
      '/audit-events/export',
      {
        schema: {
          tags: ['audit'],
          description:
            'The filtered events as JSON Lines or CSV, as a file. The export is itself audited.',
          querystring: AuditExportQuery,
          response: {
            200: z.string().describe('JSON Lines (application/x-ndjson) or CSV (text/csv)'),
            422: ErrorBody,
            ...errors,
          },
        },
      },
      async (req, reply) => {
        const res = await controller.export(req.query, auditSourceFor(req));
        // The text goes out as it is; an error body is still JSON through the route's schema.
        if (typeof res.body === 'string')
          void reply.serializer((payload: unknown) => String(payload));
        return sendResult(reply, res);
      },
    );
    // REQ-767: the org of the request's workspace, across its workspaces. The route scope is the
    // workspace's audit:read; the service then needs the person to be an org owner or admin.
    app.get(
      '/org/audit-events',
      {
        schema: {
          tags: ['audit'],
          description:
            "The organization's audit events across its workspaces, newest first, filtered and paged by cursor. Org owners and admins only.",
          querystring: OrgAuditEventListQuery,
          response: { 200: OrgAuditEventList, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.orgList(req.query, auditSourceFor(req))),
    );
    app.get(
      '/org/audit-events/export',
      {
        schema: {
          tags: ['audit'],
          description:
            "The organization's filtered events as JSON Lines or CSV, as a file. Org owners and admins only; the export is itself audited.",
          querystring: OrgAuditExportQuery,
          response: {
            200: z.string().describe('JSON Lines (application/x-ndjson) or CSV (text/csv)'),
            422: ErrorBody,
            ...errors,
          },
        },
      },
      async (req, reply) => {
        const res = await controller.orgExport(req.query, auditSourceFor(req));
        if (typeof res.body === 'string')
          void reply.serializer((payload: unknown) => String(payload));
        return sendResult(reply, res);
      },
    );
  };
}
