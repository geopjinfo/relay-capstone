import {
  ErrorBody,
  EvalRun,
  EvalRunDetail,
  EvalRunList,
  EvalRunListQuery,
  EvalRunParams,
  EvalRunCompareQuery,
  EvalRunComparison,
  EvalRunStart,
  EvalSchedule,
  EvalScheduleSave,
  NoBody,
  EvalSuite,
  EvalSuiteList,
  EvalSuiteParams,
  EvalSuiteSave,
  EvalSuiteVersionParams,
  EvalSuiteVersions,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { EvalRunController } from '../controllers/eval-run-controller.js';
import type { EvalSuiteController } from '../controllers/eval-suite-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;

/**
 * A workspace's eval suites (REQ-283, D-1671). Production only, behind RELAY_EVAL_SUITES. Any
 * member reads them; editors save new versions, each an audit event. Nothing runs from a save.
 */
export function evalSuiteRoutes(
  controller: EvalSuiteController,
  runs: EvalRunController,
  /**
   * The workspace eval runs are stored and worked in; a start's route is checked there, so the
   * route checked is the route the worker calls.
   */
  runWorkspaceId: WorkspaceRef,
): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/eval-suites',
      {
        schema: {
          tags: ['ai'],
          description:
            'The newest version of each eval suite, by name, without prompts or cases; at most 100.',
          response: { 200: EvalSuiteList, ...ERRORS },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/ai/eval-suites/:name',
      {
        schema: {
          tags: ['ai'],
          description: "An eval suite's newest version in full.",
          params: EvalSuiteParams,
          response: { 200: EvalSuite, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.latest(req.params.name)),
    );
    app.get(
      '/ai/eval-suites/:name/versions',
      {
        schema: {
          tags: ['ai'],
          description: 'Every version of an eval suite without cases, newest first; at most 200.',
          params: EvalSuiteParams,
          response: { 200: EvalSuiteVersions, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.versions(req.params.name)),
    );
    app.get(
      '/ai/eval-suites/:name/versions/:version',
      {
        schema: {
          tags: ['ai'],
          description: 'One version of an eval suite in full.',
          params: EvalSuiteVersionParams,
          response: { 200: EvalSuite, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.version(req.params.name, req.params.version)),
    );
    app.post(
      '/ai/eval-suites/:name',
      {
        schema: {
          tags: ['ai'],
          description:
            'Saves the next version of an eval suite (201), or answers the newest version (200) when nothing changed. expectedVersion is the version the save was based on, 0 for a new suite; another save landing first is 409 eval_suite_version_conflict. Each new version is an audit event.',
          params: EvalSuiteParams,
          body: EvalSuiteSave,
          response: {
            200: EvalSuite,
            201: EvalSuite,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            ...ERRORS,
          },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.save(req.params.name, req.body, auditSourceFor(req))),
    );
    app.post(
      '/ai/eval-suites/:name/runs',
      {
        schema: {
          tags: ['ai'],
          description:
            "Queues an eval run of the newest version, or of `version`, and answers 202. With `route` the run calls that live route of the workspace's gateway instead of the suite's model, at `route_version` or at the version its first answer comes from; a route that isn't live, or a version it doesn't have, is 400 on body.route or body.route_version. A workspace has at most 3 runs queued or running; a fourth is 409 eval_run_limit_reached. Each start is an audit event.",
          params: EvalSuiteParams,
          body: EvalRunStart,
          response: {
            202: EvalRun,
            404: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            ...ERRORS,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await runs.start(
            req.params.name,
            req.body,
            workspaceOf(runWorkspaceId),
            auditSourceFor(req),
          ),
        ),
    );
    app.get(
      '/ai/eval-suites/:name/schedule',
      {
        schema: {
          tags: ['ai'],
          description: "An eval suite's schedule (REQ-500); 404 when it has none.",
          params: EvalSuiteParams,
          response: { 200: EvalSchedule, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await runs.schedule(req.params.name)),
    );
    app.put(
      '/ai/eval-suites/:name/schedule',
      {
        schema: {
          tags: ['ai'],
          description:
            "Sets an eval suite's cron schedule (201 new, 200 replaced). Each occurrence queues a run of the newest version, unless a run of the suite is still queued or running, or the workspace is at its 3 active runs; either way that occurrence is skipped. A save starts again from now; paused has no next occurrence. Each save is an audit event.",
          params: EvalSuiteParams,
          body: EvalScheduleSave,
          response: {
            200: EvalSchedule,
            201: EvalSchedule,
            404: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            ...ERRORS,
          },
        },
      },
      async (req, reply) =>
        sendResult(reply, await runs.setSchedule(req.params.name, req.body, auditSourceFor(req))),
    );
    app.delete(
      '/ai/eval-suites/:name/schedule',
      {
        schema: {
          tags: ['ai'],
          description: "Removes an eval suite's schedule; runs it queued stay. Audited.",
          params: EvalSuiteParams,
          response: { 204: NoBody, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await runs.removeSchedule(req.params.name, auditSourceFor(req))),
    );
    app.get(
      '/ai/eval-runs',
      {
        schema: {
          tags: ['ai'],
          description:
            "The workspace's eval runs, newest first, at most 100 a page; `suite` narrows to one suite, `cursor` is the previous page's `next_cursor`.",
          querystring: EvalRunListQuery,
          response: { 200: EvalRunList, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await runs.list(req.query.suite, req.query.cursor)),
    );
    app.get(
      '/ai/eval-runs/:id',
      {
        schema: {
          tags: ['ai'],
          description:
            'An eval run with its summary (pass rate, confusion matrices, tokens, cost, latency) and its case results in case order.',
          params: EvalRunParams,
          response: { 200: EvalRunDetail, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await runs.get(req.params.id)),
    );
    app.get(
      '/ai/eval-runs/:id/compare',
      {
        schema: {
          tags: ['ai'],
          description:
            'Compares an eval run with an earlier run of the same suite, case by case (REQ-501): the pass rates over the cases both scored and their delta, each case that was fixed, broke or answered differently, and the cases only one of them scored. Runs of different suites are 422 eval_runs_not_comparable.',
          params: EvalRunParams,
          querystring: EvalRunCompareQuery,
          response: { 200: EvalRunComparison, 404: ErrorBody, 422: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await runs.compare(req.params.id, req.query.against)),
    );
    app.post(
      '/ai/eval-runs/:id/cancel',
      {
        schema: {
          tags: ['ai'],
          description:
            'Cancels a queued or running eval run; the results stored so far stay. A finished run is 409 eval_run_finished. Each cancel is an audit event.',
          params: EvalRunParams,
          response: { 200: EvalRun, 404: ErrorBody, 409: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await runs.cancel(req.params.id, auditSourceFor(req))),
    );
  };
}
