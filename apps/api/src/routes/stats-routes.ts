import {
  AiSpend,
  AiSpendBreakdown,
  AiSpendForecast,
  AiSpendForecastQuery,
  AiSpendQuery,
  ErrorBody,
  FailureStats,
  FailureStatsQuery,
  GradedStats,
  ProductionStats,
  StatsQuery,
  WorkflowStats,
  WorkflowStatsQuery,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { AiSpendForecastController } from '../controllers/ai-spend-forecast-controller.js';
import type { StatsController } from '../controllers/stats-controller.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** The overview's numbers (REQ-226). Platform route: behind the Bearer check. */
export function statsRoutes(
  controller: StatsController,
  opts: { readonly production: boolean },
): RouteRegistrar {
  return (app) => {
    app.get(
      '/stats',
      {
        schema: {
          tags: ['runs'],
          description:
            'Counts, success rate, duration percentiles, AI tokens and a bucketed series for ' +
            'runs created in [from, to), at most 31 days; read-only SQL.',
          querystring: StatsQuery,
          response: {
            200: opts.production ? ProductionStats : GradedStats,
            400: ErrorBody,
            ...always,
          },
        },
      },
      async (req, reply) => {
        const { from, to, bucket } = req.query;
        return sendResult(
          reply,
          await controller.get(
            {
              bucket,
              ...(from === undefined ? {} : { from }),
              ...(to === undefined ? {} : { to }),
            },
            opts.production,
          ),
        );
      },
    );
  };
}

/**
 * Per-workflow numbers for the workflows list (REQ-250, D-410). Production only, so the graded
 * route set and OpenAPI stay v1's.
 */
export function workflowStatsRoutes(controller: StatsController): RouteRegistrar {
  return (app) => {
    app.get(
      '/stats/workflows',
      {
        schema: {
          tags: ['runs'],
          description:
            'Per workflow with a run created in [from, to), at most 31 days: counts by status, ' +
            'success rate, duration percentiles and the newest run; read-only SQL.',
          querystring: WorkflowStatsQuery,
          response: { 200: WorkflowStats, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        const { from, to, workflowId, hourly } = req.query;
        return sendResult(
          reply,
          await controller.byWorkflow({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(workflowId === undefined ? {} : { workflowId }),
            ...(hourly === 'true' ? { hourly: true } : {}),
          }),
        );
      },
    );
  };
}

/**
 * The dead-letter view (REQ-238): failed runs grouped by error code. Production only,
 * behind RELAY_FAILURE_ROUTING, so the graded route set and OpenAPI stay v1's.
 */
export function failureStatsRoutes(controller: StatsController): RouteRegistrar {
  return (app) => {
    app.get(
      '/stats/failures',
      {
        schema: {
          tags: ['runs'],
          description:
            'Runs that failed in [from, to), at most 31 days, grouped by error code: counts, ' +
            'how many started an on_failure handler, the newest failure and samples; read-only SQL.',
          querystring: FailureStatsQuery,
          response: { 200: FailureStats, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        const { from, to, workflowId } = req.query;
        return sendResult(
          reply,
          await controller.failures({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(workflowId === undefined ? {} : { workflowId }),
          }),
        );
      },
    );
  };
}

/**
 * AI spend from the cost ledger (REQ-281). Production only, behind RELAY_COST_LEDGER, so the
 * graded route set and OpenAPI stay v1's.
 */
export function aiSpendRoutes(controller: StatsController): RouteRegistrar {
  return (app) => {
    app.get(
      '/stats/ai-spend',
      {
        schema: {
          tags: ['runs'],
          description:
            'AI model calls booked in [from, to), at most 31 days: calls, tokens and cost in ' +
            'micro-dollars for the total, per workflow and per run, the dearest 100 of each; ' +
            'read-only SQL.',
          querystring: AiSpendQuery,
          response: { 200: AiSpend, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        const { from, to, workflowId, runId } = req.query;
        return sendResult(
          reply,
          await controller.aiSpend({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(workflowId === undefined ? {} : { workflowId }),
            ...(runId === undefined ? {} : { runId }),
          }),
        );
      },
    );
    app.get(
      '/stats/ai-spend/breakdown',
      {
        schema: {
          tags: ['runs'],
          description:
            'AI model calls booked in [from, to), at most 31 days, split by the model that ' +
            'answered and by step (the dearest 100 of each) and by UTC day, with the total, ' +
            'from one read-only snapshot.',
          querystring: AiSpendQuery,
          response: { 200: AiSpendBreakdown, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        const { from, to, workflowId, runId } = req.query;
        return sendResult(
          reply,
          await controller.aiSpendBreakdown({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(workflowId === undefined ? {} : { workflowId }),
            ...(runId === undefined ? {} : { runId }),
          }),
        );
      },
    );
  };
}

/**
 * This month's AI spend and its month-end forecast (REQ-429), registered with the other spend
 * routes behind RELAY_COST_LEDGER.
 */
export function aiSpendForecastRoutes(controller: AiSpendForecastController): RouteRegistrar {
  return (app) => {
    app.get(
      '/stats/ai-spend/forecast',
      {
        schema: {
          tags: ['runs'],
          description:
            "This UTC month's AI spend to date and a month-end projection, for the workspace, " +
            'each workflow and each answering model: a weekday-aware trailing average over 28 ' +
            'days with a one standard deviation band, none under 7 days of history; and the day ' +
            'each monthly budget was or is projected to be reached; read-only SQL.',
          querystring: AiSpendForecastQuery,
          response: { 200: AiSpendForecast, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => sendResult(reply, await controller.forecast(req.query.asOf)),
    );
  };
}
