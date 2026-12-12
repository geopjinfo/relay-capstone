import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteParams,
  RouteRetire,
  RouteCompleteRequest,
  ROUTE_COMPLETE_MAX_CHARS,
  RouteCompleteResult,
  RouteTestResult,
  type RouteVersion,
} from '../provider-connection-dependencies.js';
import type { PrismFastify } from './chat-routes.js';
import { reply200, ResponseShapeError } from './zod-serializer.js';

type RouteRefusal =
  | {
      readonly kind: 'invalid_step';
      readonly index: number;
      readonly reason:
        'unknown_connection' | 'unknown_model' | 'no_structured_output' | 'data_controls';
    }
  | { readonly kind: 'cache_zero_retention' }
  | { readonly kind: 'conflict'; readonly latest: number }
  | { readonly kind: 'route_limit' }
  | { readonly kind: 'version_limit' }
  | { readonly kind: 'not_found' };

interface RouteAdmin {
  list(workspaceId: string): Promise<RouteVersion[]>;
  history(workspaceId: string, alias: string): Promise<RouteHistory | undefined>;
  save(workspaceId: string, alias: string, input: RouteInput): Promise<RouteChange | RouteRefusal>;
  retire(
    workspaceId: string,
    alias: string,
    input: RouteRetire,
  ): Promise<RouteChange | RouteRefusal>;
}

/** Sends one test prompt through a route as the workspace's run key (REQ-426). */
interface RouteTesting {
  test(
    workspaceId: string,
    alias: string,
  ): Promise<RouteTestResult | { kind: 'run_key_missing' } | { kind: 'not_found' }>;
  /** One simulator model call through a route as the run key (REQ-338). */
  complete(
    workspaceId: string,
    alias: string,
    req: RouteCompleteRequest,
  ): Promise<RouteCompleteResult | { kind: 'run_key_missing' } | { kind: 'not_found' }>;
}

const digest = (value: string) => createHash('sha256').update(value).digest();
const Workspace = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
const ClientStatus = z.object({
  statusCode: z.union([z.literal(400), z.literal(413), z.literal(415)]),
});
const error = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message, ...extra },
});

const REFUSALS = {
  invalid_step: 400,
  cache_zero_retention: 400,
  conflict: 409,
  route_limit: 409,
  version_limit: 409,
  not_found: 404,
} as const satisfies Record<RouteRefusal['kind'], number>;

function refusal(r: RouteRefusal) {
  switch (r.kind) {
    case 'invalid_step':
      return error('invalid_route_step', `step ${String(r.index)}: ${r.reason}`, {
        index: r.index,
        reason: r.reason,
      });
    case 'cache_zero_retention':
      return error(
        'route_cache_zero_retention',
        'a route that requires zero retention cannot keep answers in the cache',
      );
    case 'conflict':
      return error('route_version_conflict', 'the route changed since that version', {
        latestVersion: r.latest,
      });
    case 'route_limit':
      return error('route_limit', 'the workspace has reached its route limit');
    case 'version_limit':
      return error('route_version_limit', 'the route has reached its version limit');
    case 'not_found':
      return error('not_found', 'route not found');
  }
}

const isRefusal = (v: object): v is RouteRefusal => 'kind' in v;

/** Admin routes for workspace routes (REQ-415), under the same token as connections. */
export function workspaceRouteRoutes(
  app: PrismFastify,
  token: string,
  service: RouteAdmin,
  tester?: RouteTesting,
): void {
  const expected = digest(`Bearer ${token}`);
  const base = '/admin/workspaces/:workspaceId/routes';
  void app.register((routes, _opts, done) => {
    routes.addHook('onRequest', async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      const auth = req.headers.authorization;
      if (auth === undefined || !timingSafeEqual(expected, digest(auth))) {
        return reply.code(401).send(error('unauthorized', 'missing or invalid admin token'));
      }
    });
    routes.setErrorHandler((err, req, reply) => {
      const parsed = ClientStatus.safeParse(err);
      if (parsed.success) {
        return reply
          .code(parsed.data.statusCode)
          .send(error('invalid_request', 'invalid route request'));
      }
      if (err instanceof ResponseShapeError)
        req.log.error({ issues: err.issues }, 'workspace route request failed');
      else req.log.error('workspace route request failed');
      return reply.code(500).send(error('internal', 'internal error'));
    });

    routes.get<{ Params: { workspaceId: string } }>(
      base,
      reply200(RouteList),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        if (!scope.success)
          return reply.code(400).send(error('invalid_request', 'invalid workspace'));
        return reply.send(await service.list(scope.data));
      },
    );

    routes.get<{ Params: { workspaceId: string; alias: string } }>(
      `${base}/:alias`,
      reply200(RouteHistory),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = RouteParams.safeParse({ alias: req.params.alias });
        if (!scope.success || !params.success)
          return reply.code(400).send(error('invalid_request', 'invalid route'));
        const out = await service.history(scope.data, params.data.alias);
        if (out === undefined) return reply.code(404).send(error('not_found', 'route not found'));
        return reply.send(out);
      },
    );

    routes.post<{ Params: { workspaceId: string; alias: string } }>(
      `${base}/:alias`,
      { bodyLimit: 16_384, ...reply200(RouteChange) },
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = RouteParams.safeParse({ alias: req.params.alias });
        const body = RouteInput.safeParse(req.body);
        if (!scope.success || !params.success || !body.success)
          return reply.code(400).send(error('invalid_request', 'invalid route request'));
        const out = await service.save(scope.data, params.data.alias, body.data);
        if (isRefusal(out)) return reply.code(REFUSALS[out.kind]).send(refusal(out));
        return reply.send(out);
      },
    );

    routes.post<{ Params: { workspaceId: string; alias: string } }>(
      `${base}/:alias/retire`,
      { bodyLimit: 1_024, ...reply200(RouteChange) },
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = RouteParams.safeParse({ alias: req.params.alias });
        const body = RouteRetire.safeParse(req.body ?? {});
        if (!scope.success || !params.success || !body.success)
          return reply.code(400).send(error('invalid_request', 'invalid route request'));
        const out = await service.retire(scope.data, params.data.alias, body.data);
        if (isRefusal(out)) return reply.code(REFUSALS[out.kind]).send(refusal(out));
        return reply.send(out);
      },
    );

    // A failed test is still a 200: the route answered the admin's question, which was "does it
    // work"; only a test that couldn't be sent is an error (REQ-426).
    if (tester !== undefined) {
      routes.post<{ Params: { workspaceId: string; alias: string } }>(
        `${base}/:alias/test`,
        { bodyLimit: 1_024, ...reply200(RouteTestResult) },
        async (req, reply) => {
          const scope = Workspace.safeParse(req.params.workspaceId);
          const params = RouteParams.safeParse({ alias: req.params.alias });
          if (!scope.success || !params.success)
            return reply.code(400).send(error('invalid_request', 'invalid route'));
          const out = await tester.test(scope.data, params.data.alias);
          if ('kind' in out && out.kind === 'not_found') {
            return reply.code(404).send(error('not_found', 'route not found'));
          }
          if ('kind' in out) {
            return reply
              .code(409)
              .send(error('run_key_missing', 'the workspace has no run key; mint one first'));
          }
          return reply.send(out);
        },
      );
      // The same answers as the test, with the caller's messages and the model's whole reply.
      routes.post<{ Params: { workspaceId: string; alias: string } }>(
        `${base}/:alias/complete`,
        // Every message at the cap, JSON-escaped, with room for the envelope.
        { bodyLimit: 2 * ROUTE_COMPLETE_MAX_CHARS * 6 + 4_096, ...reply200(RouteCompleteResult) },
        async (req, reply) => {
          const scope = Workspace.safeParse(req.params.workspaceId);
          const params = RouteParams.safeParse({ alias: req.params.alias });
          if (!scope.success || !params.success)
            return reply.code(400).send(error('invalid_request', 'invalid route'));
          const body = RouteCompleteRequest.safeParse(req.body);
          if (!body.success) return reply.code(400).send(error('invalid_request', 'invalid body'));
          const total = body.data.messages.reduce((n, m) => n + m.content.length, 0);
          if (total > ROUTE_COMPLETE_MAX_CHARS)
            return reply.code(400).send(error('invalid_request', 'messages are too long'));
          const out = await tester.complete(scope.data, params.data.alias, body.data);
          if ('kind' in out && out.kind === 'not_found') {
            return reply.code(404).send(error('not_found', 'route not found'));
          }
          if ('kind' in out) {
            return reply
              .code(409)
              .send(error('run_key_missing', 'the workspace has no run key; mint one first'));
          }
          return reply.send(out);
        },
      );
    }
    done();
  });
}
