import {
  ErrorBody,
  ProductionRunList,
  ProductionRunListQuery,
  ProductionRunResponse,
  RunAcknowledgement,
  ProductionStep,
  RunList,
  RunListQuery,
  RunParams,
  RunQuery,
  RunResponse,
  RunVersion,
  Step,
  StepParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { RunController } from '../controllers/run-controller.js';
import { actorOf } from './auth-prehandler.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** Run reads (AC §3, REQ-022). Platform routes: behind the Bearer check. */
export function runRoutes(controller: RunController, production = false): RouteRegistrar {
  return (app) => {
    // Newest first, keyset paged (REQ-030, REQ-077, SAD 13.1.8).
    app.get(
      '/runs',
      {
        schema: {
          tags: ['runs'],
          description:
            'Runs, newest first, keyset paged on (created_at, id). Follow next_cursor until it ' +
            'is null; a cursor this api did not issue is a 400. Rows carry no input or snapshot. ' +
            'Filters combine with AND; keep them the same while following a cursor.',
          querystring: production ? ProductionRunListQuery : RunListQuery,
          response: { 200: production ? ProductionRunList : RunList, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        const { workflowId, limit, cursor, status, trigger, errorCode, idPrefix } = req.query;
        const { createdFrom, createdTo } = req.query;
        // Only the production schema lets the parameter through (REQ-372).
        const unacknowledged = 'unacknowledged' in req.query && req.query.unacknowledged === 'true';
        const retrying = 'retrying' in req.query && req.query.retrying === 'true';
        const minDurationMs =
          'minDurationMs' in req.query && typeof req.query.minDurationMs === 'number'
            ? req.query.minDurationMs
            : undefined;
        return sendResult(
          reply,
          await controller.list({
            limit,
            ...(workflowId === undefined ? {} : { workflowId }),
            ...(cursor === undefined ? {} : { cursor }),
            ...(status === undefined ? {} : { statuses: status }),
            ...(trigger === undefined ? {} : { triggerType: trigger }),
            ...(errorCode === undefined ? {} : { errorCode }),
            ...(createdFrom === undefined ? {} : { createdFrom }),
            ...(createdTo === undefined ? {} : { createdTo }),
            ...(idPrefix === undefined ? {} : { idPrefix }),
            ...(unacknowledged ? { unacknowledged } : {}),
            ...(retrying ? { retrying } : {}),
            ...(minDurationMs === undefined ? {} : { minDurationMs }),
            // Production rows say which step waits to retry (REQ-369) and how far the run got
            // (REQ-227); graded rows stay v1's.
            ...(production ? { production: true } : {}),
          }),
        );
      },
    );
    app.get(
      '/runs/:runId',
      {
        schema: {
          tags: ['runs'],
          description:
            'The run and its trace. steps=summary leaves out each step input, output and ' +
            'attempts; read one step in full from /runs/{runId}/steps/{stepSeq}.',
          params: RunParams,
          querystring: RunQuery,
          response: {
            200: production ? ProductionRunResponse : RunResponse,
            400: ErrorBody,
            404: ErrorBody,
            ...always,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.get(
            req.params.runId,
            req.query.steps === 'summary',
            actorOf(req)?.kind !== 'api_key',
            production,
          ),
        ),
    );
    // Production only (REQ-374): its own route, so the strict v1 run shape stays as it is.
    if (production) {
      app.get(
        '/runs/:runId/version',
        {
          schema: {
            tags: ['runs'],
            description:
              'The version the run executes and the version its workflow serves now, to compare ' +
              'them. A run from before versions answers null.',
            params: RunParams,
            response: { 200: RunVersion, 400: ErrorBody, 404: ErrorBody, ...always },
          },
        },
        async (req, reply) => sendResult(reply, await controller.version(req.params.runId)),
      );
    }
    // One step with its I/O, for a detail page that loaded the summary (REQ-227).
    app.get(
      '/runs/:runId/steps/:stepSeq',
      {
        schema: {
          tags: ['runs'],
          params: StepParams,
          response: {
            200: production ? ProductionStep : Step,
            400: ErrorBody,
            404: ErrorBody,
            ...always,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.getStep(req.params.runId, req.params.stepSeq, production),
        ),
    );
    if (!production) return;
    // Seen it: the run leaves the attention list, and only an audit row records it (REQ-372).
    app.post(
      '/runs/:runId/acknowledge',
      {
        schema: {
          tags: ['runs'],
          description:
            'Acknowledge a finished run, so `GET /runs?unacknowledged=true` leaves it out ' +
            '(REQ-372). Writes one `acknowledged` audit row the first time; again, it answers ' +
            'with the first time and writes nothing. The run is never changed. A run still ' +
            'queued, running or waiting is a 409 run_not_finished. Production profile only.',
          params: RunParams,
          response: {
            200: RunAcknowledgement,
            404: ErrorBody,
            409: ErrorBody,
            ...always,
          },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.acknowledge(req.params.runId, auditSourceFor(req))),
    );
  };
}
