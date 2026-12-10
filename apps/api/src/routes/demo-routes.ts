import type { FastifyRequest } from 'fastify';
import {
  DecisionResponse,
  DemoRunList,
  DemoRunParams,
  DemoRunRequest,
  DemoVisitor,
  DemoWorkflowList,
  ErrorBody,
  NoBody,
  ProductionRunResponse,
  RecoverRequest,
  RecoveryChild,
  RecoveryConflict,
  RecoveryCreated,
  RecoveryPreview,
  TriggerResponse,
} from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { AddonController } from '../controllers/addon-controller.js';
import type { DemoController } from '../controllers/demo-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { AuditSource } from '../lib/audit-source.js';
import { addressBucket } from '../lib/rate-limiter.js';
import { registerAddonRoutes } from './addon-routes.js';
import { auditSourceFor } from './audit-source.js';
import { EMPTY_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const tags = ['demo'];
const always = { 500: ErrorBody, 503: ErrorBody };
const visitorOnly = { 401: ErrorBody, ...always };
/** A run input on the demo is a seeded payload or a hand-edited one; 16 KiB is plenty. */
const DEMO_RUN_BODY_BYTES = 16 * 1_024;

const noVisitor = toErrorResult({
  code: 'unauthorized',
  message: 'Send the demo token from POST /demo/visitors as a Bearer token',
});

/**
 * The hosted trial's open api (REQ-486, D-1454), registered only with `RELAY_HOSTED_DEMO` on.
 * Outside the platform hook: the platform never accepts a visitor token, and these routes accept
 * nothing else. Every route but `POST /demo/visitors` needs one.
 */
/**
 * `recovery`: whether RELAY_RECOVERY is on, so the recover routes exist at all (REQ-585).
 * `addons`: set with RELAY_BYOK on, so a visitor can try the add-ons on their own key (REQ-653).
 */
export function demoRoutes(
  controller: DemoController,
  opts: { recovery: boolean; addons?: AddonController } = { recovery: false },
): RouteRegistrar {
  const visitors = new WeakMap<FastifyRequest, string>();
  const visitorOf = (req: FastifyRequest): string => {
    const id = visitors.get(req);
    // The hook below ran for every route in this plugin, so this is a wiring fault.
    if (id === undefined) throw new Error('demo route reached without a visitor');
    return id;
  };
  // No platform actor reaches these routes, so starts and decisions are recorded as the system,
  // with the request's own id to trace them.
  const sourceOf = (req: FastifyRequest): AuditSource => auditSourceFor(req);

  return (app) => {
    app.post(
      '/demo/visitors',
      {
        bodyLimit: EMPTY_BODY_BYTES,
        schema: {
          tags,
          description:
            'A passwordless demo visitor. The token is shown once; send it as a Bearer token on ' +
            'the other /demo routes. A few new visitors per address an hour.',
          body: NoBody,
          response: { 201: DemoVisitor, 400: ErrorBody, 429: ErrorBody, ...always },
        },
      },
      async (req, reply) =>
        // req.ip believes forwarded headers only from RELAY_TRUSTED_PROXIES (REQ-269).
        sendResult(reply, await controller.addVisitor(addressBucket(req.ip))),
    );

    void app.register((demo: RelayFastify, _opts, done) => {
      // onRequest, so a caller without a token costs no body parsing.
      demo.addHook('onRequest', async (req, reply) => {
        const header = req.headers.authorization;
        const token = header?.startsWith('Bearer ') === true ? header.slice(7) : '';
        const visitor = await controller.visitorFor(token);
        if (visitor === null) return sendResult(reply, noVisitor);
        visitors.set(req, visitor);
        return undefined;
      });

      demo.get(
        '/demo/workflows',
        {
          schema: {
            tags,
            description: 'The workflows a demo visitor may start.',
            response: { 200: DemoWorkflowList, ...visitorOnly },
          },
        },
        async (_req, reply) => sendResult(reply, await controller.workflows()),
      );
      demo.post(
        '/demo/runs',
        {
          bodyLimit: DEMO_RUN_BODY_BYTES,
          schema: {
            tags,
            description:
              'Start one of the demo workflows. Each visitor has an hourly limit (429), and the ' +
              'demo as a whole a cap on queued and running runs (503 queue_full).',
            body: DemoRunRequest,
            response: {
              202: TriggerResponse,
              400: ErrorBody,
              404: ErrorBody,
              409: ErrorBody,
              413: ErrorBody,
              415: ErrorBody,
              422: ErrorBody,
              429: ErrorBody,
              ...visitorOnly,
            },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.start(
              visitorOf(req),
              req.body.workflow_id,
              req.body.input ?? {},
              req.log,
              sourceOf(req),
            ),
          ),
      );
      demo.get(
        '/demo/runs',
        {
          schema: {
            tags,
            description: 'The runs this visitor started, newest first.',
            response: { 200: DemoRunList, ...visitorOnly },
          },
        },
        async (req, reply) => sendResult(reply, await controller.runs(visitorOf(req))),
      );
      demo.get(
        '/demo/runs/:runId',
        {
          schema: {
            tags,
            description: "One of this visitor's runs with its steps; any other run is a 404.",
            params: DemoRunParams,
            // The production shape: a recovered run's steps carry `carried_from` (REQ-585).
            response: {
              200: ProductionRunResponse,
              400: ErrorBody,
              404: ErrorBody,
              ...visitorOnly,
            },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.run(visitorOf(req), req.params.runId)),
      );
      for (const [verb, decision] of [
        ['approve', 'approved'],
        ['reject', 'rejected'],
      ] as const) {
        demo.post(
          `/demo/runs/:runId/${verb}`,
          {
            bodyLimit: EMPTY_BODY_BYTES,
            schema: {
              tags,
              description: `${verb === 'approve' ? 'Approve' : 'Reject'} the gate one of this visitor's runs is waiting on.`,
              params: DemoRunParams,
              body: NoBody,
              response: {
                200: DecisionResponse,
                400: ErrorBody,
                // A gate whose approval policy names approvers refuses the demo approver.
                403: ErrorBody,
                404: ErrorBody,
                409: ErrorBody,
                415: ErrorBody,
                422: ErrorBody,
                ...visitorOnly,
              },
            },
          },
          async (req, reply) =>
            sendResult(
              reply,
              await controller.decide(
                visitorOf(req),
                req.params.runId,
                decision,
                req.log,
                sourceOf(req),
              ),
            ),
        );
      }
      if (opts.addons !== undefined) {
        registerAddonRoutes(demo, opts.addons, {
          base: '/demo/addons',
          tag: 'demo',
          who: (req) => `visitor:${visitorOf(req)}`,
        });
      }
      // Recovery of the visitor's own failed runs (REQ-585), only with RELAY_RECOVERY on;
      // without it neither route exists, so both answer 404 before reading a body.
      if (opts.recovery) {
        demo.get(
          '/demo/runs/:runId/recover',
          {
            schema: {
              tags,
              description:
                "What recovering one of this visitor's failed runs would carry, run again and ask again.",
              params: DemoRunParams,
              response: { 200: RecoveryPreview, 400: ErrorBody, 404: ErrorBody, ...visitorOnly },
            },
          },
          async (req, reply) => {
            void reply.header('Cache-Control', 'no-store');
            return sendResult(
              reply,
              await controller.recoveryPreview(visitorOf(req), req.params.runId, req.log),
            );
          },
        );
        demo.post(
          '/demo/runs/:runId/recover',
          {
            // The body is `{"confirm": true}` and nothing more.
            bodyLimit: 1_024,
            schema: {
              tags,
              description:
                "Recover one of this visitor's failed runs; the new run is the visitor's too.",
              params: DemoRunParams,
              body: RecoverRequest,
              response: {
                200: RecoveryChild,
                202: RecoveryCreated,
                400: ErrorBody,
                404: ErrorBody,
                409: RecoveryConflict,
                415: ErrorBody,
                429: ErrorBody,
                ...visitorOnly,
              },
            },
          },
          async (req, reply) =>
            sendResult(
              reply,
              await controller.recover(visitorOf(req), req.params.runId, req.log, sourceOf(req)),
            ),
        );
      }
      done();
    });
  };
}
