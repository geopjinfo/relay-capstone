import {
  ErrorBody,
  NoBody,
  PinParams,
  PinRequest,
  Sample,
  SampleCreateRequest,
  SampleList,
  SampleParams,
  SampleUpdateRequest,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { SampleController } from '../controllers/sample-controller.js';
import { auditSourceFor } from './audit-source.js';
import { SAMPLE_BODY_BYTES } from './body-limits.js';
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
 * Builder test data (REQ-334, ADR-0004): named trigger samples and per-step pinned outputs.
 * Production profile only. Nothing that runs reads them: a real run never sees a pin.
 */
export function sampleRoutes(controller: SampleController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/samples',
      {
        schema: {
          tags: ['builder'],
          description: "The workflow's live samples and pins, without their data.",
          params: WorkflowParams,
          response: { 200: SampleList, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.params.workflowId)),
    );
    app.post(
      '/workflows/:workflowId/samples',
      {
        bodyLimit: SAMPLE_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            'Adds a named trigger sample, kept for 30 days after its last save. To reuse a past run input, read the run and send its input with `source_run_id`; such a sample is always marked as personal data.',
          params: WorkflowParams,
          body: SampleCreateRequest,
          response: { 201: Sample, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.create(req.params.workflowId, req.body, auditSourceFor(req)),
        ),
    );
    app.get(
      '/workflows/:workflowId/samples/:sampleId',
      {
        schema: {
          tags: ['builder'],
          description: 'One sample or pin with its data.',
          params: SampleParams,
          response: { 200: Sample, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.get(req.params.workflowId, req.params.sampleId)),
    );
    app.put(
      '/workflows/:workflowId/samples/:sampleId',
      {
        bodyLimit: SAMPLE_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description: "Replaces a trigger sample's name, data and flag, and restarts its 30 days.",
          params: SampleParams,
          body: SampleUpdateRequest,
          response: { 200: Sample, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.update(req.params.workflowId, req.params.sampleId, req.body),
        ),
    );
    app.delete(
      '/workflows/:workflowId/samples/:sampleId',
      {
        schema: {
          tags: ['builder'],
          params: SampleParams,
          response: { 204: NoBody, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.remove(req.params.workflowId, req.params.sampleId)),
    );
    app.put(
      '/workflows/:workflowId/pins/:nodeId',
      {
        bodyLimit: SAMPLE_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            "Sets the step's pinned output, which builder tests use in place of running it. Never used by a real run.",
          params: PinParams,
          body: PinRequest,
          response: { 200: Sample, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.putPin(
            req.params.workflowId,
            req.params.nodeId,
            req.body,
            auditSourceFor(req),
          ),
        ),
    );
    app.delete(
      '/workflows/:workflowId/pins/:nodeId',
      {
        schema: {
          tags: ['builder'],
          params: PinParams,
          response: { 204: NoBody, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.removePin(req.params.workflowId, req.params.nodeId)),
    );
  };
}
