import { ErrorBody, Stats, StatsQuery } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { StatsController } from '../controllers/stats-controller.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** The overview's numbers (REQ-226). Platform route: behind the Bearer check. */
export function statsRoutes(controller: StatsController): RouteRegistrar {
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
          response: { 200: Stats, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        const { from, to, bucket } = req.query;
        return sendResult(
          reply,
          await controller.get({
            bucket,
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
          }),
        );
      },
    );
  };
}
