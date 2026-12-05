import type { ErrorBody } from '@relay/contract';
import type { ServiceFailure } from '../services/result.js';
import { ERROR_STATUS } from './error-map.js';

export interface HttpResult<T> {
  readonly status: number;
  readonly body: T;
  /** An array sends the header once per value, as two Set-Cookie lines need. */
  readonly headers?: Readonly<Record<string, string | string[]>>;
}

/** Success statuses, the only place besides error-map.ts that knows HTTP statuses. */
export const SUCCESS_STATUS = {
  ready: 200,
  flags: 200,
  health: 200,
  listWorkflows: 200,
  getWorkflow: 200,
  createWorkflow: 201,
  updateWorkflow: 200,
  publishWorkflow: 200,
  validateWorkflow: 200,
  catalog: 200,
  discoverWorkflows: 200,
  listVersions: 200,
  getVersion: 200,
  diffVersions: 200,
  rollback: 200,
  getSchedule: 200,
  getBuilder: 200,
  saveBuilderUi: 200,
  getBuilderDraft: 200,
  saveBuilderDraft: 200,
  commitBuilderDraft: 200,
  discardBuilderDraft: 204,
  listSamples: 200,
  getSample: 200,
  createSample: 201,
  updateSample: 200,
  deleteSample: 204,
  putPin: 200,
  deletePin: 204,
  pauseSchedule: 200,
  resumeSchedule: 200,
  trigger: 202,
  rerun: 202,
  rerunPreview: 200,
  bulkCreate: 202,
  bulkGet: 200,
  bulkStop: 200,
  getRetention: 200,
  putRetention: 200,
  eraseRun: 200,
  eraseSubject: 200,
  getRun: 200,
  listRuns: 200,
  getStats: 200,
  getWorkflowStats: 200,
  getFailureStats: 200,
  getStep: 200,
  cancelEnded: 200,
  cancelRequested: 202,
  listApprovals: 200,
  getApproval: 200,
  decideApproval: 200,
  deliverWaitEvent: 200,
  completeWaitpoint: 200,
  compileDraft: 201,
  compileRefusal: 200,
  createApiKey: 201,
  listApiKeys: 200,
  listAuditEvents: 200,
  listAiRequests: 200,
  getAiCapture: 200,
  setAiCapture: 200,
  getAiRequestContent: 200,
  verifyAudit: 200,
  exportAudit: 200,
  simulate: 200,
  getApiKey: 200,
  revokeApiKey: 200,
  putSecret: 201,
  listSecrets: 200,
  getSecret: 200,
  revokeSecret: 200,
  putConnection: 201,
  listConnections: 200,
  catalogConnections: 200,
  getConnection: 200,
  setConnectionEnabled: 200,
  checkConnection: 200,
  previewSlackLink: 200,
  linkSlack: 201,
  listSlackLinks: 200,
  unlinkSlack: 204,
  connectionUsage: 200,
  createIntegrationVersion: 201,
  keepIntegrationVersion: 200,
  listIntegrations: 200,
  getIntegration: 200,
  getIntegrationOperation: 200,
  createWebhook: 201,
  listWebhooks: 200,
  getWebhook: 200,
  updateWebhook: 200,
  rotateWebhookSecret: 200,
  deleteWebhook: 204,
  listWebhookDeliveries: 200,
  redeliverWebhook: 200,
  testWebhook: 202,
  listApprovalPolicies: 200,
  putApprovalPolicy: 200,
  approvalVotes: 200,
  login: 200,
  getSession: 200,
  logout: 204,
  authMethods: 200,
  oidcStart: 302,
  oidcCallback: 302,
  getHierarchy: 200,
  renameHierarchy: 200,
  createProject: 201,
  deleteProject: 204,
  assignProject: 204,
} as const;

export function errorBody(failure: ServiceFailure): ErrorBody {
  return {
    error: {
      code: failure.code,
      message: failure.message,
      ...(failure.details === undefined ? {} : { details: [...failure.details] }),
    },
  };
}

export function toErrorResult(failure: ServiceFailure): HttpResult<ErrorBody> {
  return {
    status: ERROR_STATUS[failure.code],
    body: errorBody(failure),
    // database_busy is a lock wait that timed out; one second is enough for it to clear.
    ...(failure.code === 'database_busy' ? { headers: { 'retry-after': '1' } } : {}),
    ...(failure.retryAfterSeconds === undefined
      ? {}
      : {
          headers: {
            'retry-after': String(failure.retryAfterSeconds),
            'cache-control': 'no-store',
          },
        }),
  };
}
