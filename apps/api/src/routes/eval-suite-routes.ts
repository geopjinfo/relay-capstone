import {
  ErrorBody,
  EvalSuite,
  EvalSuiteList,
  EvalSuiteParams,
  EvalSuiteSave,
  EvalSuiteVersionParams,
  EvalSuiteVersions,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { EvalSuiteController } from '../controllers/eval-suite-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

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
export function evalSuiteRoutes(controller: EvalSuiteController): RouteRegistrar {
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
  };
}
