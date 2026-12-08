import {
  ErrorBody,
  TemplateDetail,
  TemplateInstantiateRequest,
  TemplateInstantiateResponse,
  TemplateList,
  TemplateListQuery,
  TemplateParams,
  TemplateSimulateRequest,
} from '@relay/contract';
import { z } from 'zod';
import type { RouteRegistrar } from '../app.js';
import type { TemplateController } from '../controllers/template-controller.js';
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
const writes = { ...reads, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody, 422: ErrorBody };

/**
 * Workflow templates (REQ-341, REQ-340's checked-in manifests): production with RELAY_TEMPLATES
 * on. Instantiate makes a draft through the create path and never publishes.
 */
export function templateRoutes(controller: TemplateController): RouteRegistrar {
  return (app) => {
    app.get(
      '/templates',
      {
        schema: {
          tags: ['templates'],
          description:
            "The workflow templates this deployment ships, in id order, each with its trigger, step types, the fields the use form asks for and its named samples; then, with RELAY_WORKSPACE_TEMPLATES, the templates saved in the caller's workspace (`source: workspace`, REQ-345). `q`, `trigger` and `uses` narrow the list.",
          querystring: TemplateListQuery,
          response: { 200: TemplateList, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.query)),
    );
    app.get(
      '/templates/:templateId',
      {
        schema: {
          tags: ['templates'],
          description:
            'One template with its definition. Secrets in it are placeholders that instantiate fills.',
          params: TemplateParams,
          response: { 200: TemplateDetail, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.templateId)),
    );
    app.get(
      '/templates/:templateId/thumbnail',
      {
        schema: {
          tags: ['templates'],
          description:
            "The template's thumbnail, an SVG drawn from its definition: at build time for a checked-in template, on request for a workspace one.",
          params: TemplateParams,
          response: { 200: z.string().describe('image/svg+xml'), ...reads },
        },
      },
      async (req, reply) => {
        const res = await controller.thumbnail(req.params.templateId);
        if (typeof res.body === 'string')
          void reply.serializer((payload: unknown) => String(payload));
        return sendResult(reply, res);
      },
    );
    app.post(
      '/templates/:templateId/simulate',
      {
        schema: {
          tags: ['templates'],
          description:
            "Runs one of the template's own samples through the simulator, as `POST /sandbox/simulate` does: one JSON event per line, ending with `end`. Nothing is stored or sent.",
          params: TemplateParams,
          body: TemplateSimulateRequest,
          response: {
            200: z.string().describe('JSON Lines (application/x-ndjson), one SimulationEvent each'),
            ...writes,
            429: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const res = await controller.simulate(req.params.templateId, req.body.sample, req.log);
        if (typeof res.body === 'string')
          void reply.serializer((payload: unknown) => String(payload));
        return sendResult(reply, res);
      },
    );
    app.post(
      '/templates/:templateId/instantiate',
      {
        schema: {
          tags: ['templates'],
          description:
            'Makes a new draft workflow from the template through the create path, with the given field values, name and id; a taken id gets `_2`, `_3` and so on. It never publishes. A webhook template gets a random trigger secret unless one is sent, and the answer shows it this once.',
          params: TemplateParams,
          body: TemplateInstantiateRequest,
          response: { 201: TemplateInstantiateResponse, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.instantiate(
            req.params.templateId,
            req.body,
            req.log,
            auditSourceFor(req),
          ),
        ),
    );
  };
}
