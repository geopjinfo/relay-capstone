import { ErrorBody, FeatureFlagsResponse, FLAG_REGISTRY, type ResolvedFlag } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const sessionRequired = toErrorResult({
  code: 'forbidden',
  message: 'Reading the feature registry requires a signed-in session',
});

export function featuresRoutes(flags: readonly ResolvedFlag[]): RouteRegistrar {
  const registry = FLAG_REGISTRY.map(({ name, description, graded, defaults }) => ({
    name,
    description,
    graded,
    default: defaults.production,
  }));

  return (app) => {
    app.get(
      '/admin/features',
      {
        schema: {
          tags: ['settings'],
          description: 'List the production API flags, their sources, and the feature registry.',
          response: {
            200: FeatureFlagsResponse,
            401: ErrorBody,
            403: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return reply.send({ profile: 'production', flags: [...flags], registry });
      },
    );
  };
}
