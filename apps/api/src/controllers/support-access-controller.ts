import type {
  ErrorBody,
  SupportGrant,
  SupportGrantList,
  SupportRunDetail,
  SupportRunList,
  SupportWorkflowList,
} from '@relay/contract';
import { z } from 'zod';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { OperatorActor } from '../services/operator-service.js';
import type {
  StepRecord,
  SupportAccessService,
  SupportGrantRecord as GrantRecord,
  SupportRunRow,
} from '../services/support-access-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Support access (REQ-781): the org's grants, and the operator's reads under one. */
export interface SupportAccessController {
  grant(hours: number, source: AuditSource): Promise<HttpResult<SupportGrant | ErrorBody>>;
  list(source: AuditSource): Promise<HttpResult<SupportGrantList | ErrorBody>>;
  revoke(grantId: string, source: AuditSource): Promise<HttpResult<SupportGrant | ErrorBody>>;
  workflows(
    orgId: string,
    actor: OperatorActor,
    log: Logger,
  ): Promise<HttpResult<SupportWorkflowList | ErrorBody>>;
  runs(
    orgId: string,
    actor: OperatorActor,
    log: Logger,
  ): Promise<HttpResult<SupportRunList | ErrorBody>>;
  run(
    params: { orgId: string; workspaceId: string; runId: string },
    actor: OperatorActor,
    log: Logger,
  ): Promise<HttpResult<SupportRunDetail | ErrorBody>>;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

const toGrant = (g: GrantRecord): SupportGrant => ({
  id: g.id,
  granted_by: g.grantedBy,
  created_at: g.createdAt.toISOString(),
  expires_at: g.expiresAt.toISOString(),
});

/** Code and message only: an upstream error's body is payload, so it stays behind (D-2194). */
const Failure = z.object({ code: z.string(), message: z.string() });
// A message can quote tenant text, so the operator sees at most its first 200 characters.
const MESSAGE_MAX = 200;
const failure = (e: unknown): { code: string; message: string } | null => {
  const parsed = Failure.safeParse(e);
  return parsed.success
    ? { code: parsed.data.code, message: parsed.data.message.slice(0, MESSAGE_MAX) }
    : null;
};

const toRun = (r: SupportRunRow) => ({
  workspace_id: r.workspaceId,
  id: r.id,
  workflow_id: r.workflowId,
  workflow_name: r.workflowName,
  status: r.status,
  trigger_type: r.triggerType,
  error: failure(r.error),
  created_at: r.createdAt.toISOString(),
  started_at: iso(r.startedAt),
  finished_at: iso(r.finishedAt),
});

const toStep = (s: StepRecord) => ({
  step_seq: s.stepSeq,
  node_id: s.nodeId,
  node_type: s.nodeType,
  status: s.status,
  attempt: s.attempt,
  error: failure(s.error),
  started_at: s.startedAt.toISOString(),
  finished_at: iso(s.finishedAt),
});

export function createSupportAccessController(
  service: SupportAccessService,
): SupportAccessController {
  return {
    async grant(hours, source) {
      const res = await service.grant(hours, source);
      return res.ok
        ? { status: SUCCESS_STATUS.grantSupportAccess, body: toGrant(res.value) }
        : toErrorResult(res.error);
    },
    async list(source) {
      const res = await service.list(source);
      return res.ok
        ? { status: SUCCESS_STATUS.listSupportGrants, body: { grants: res.value.map(toGrant) } }
        : toErrorResult(res.error);
    },
    async revoke(grantId, source) {
      const res = await service.revoke(grantId, source);
      return res.ok
        ? { status: SUCCESS_STATUS.revokeSupportAccess, body: toGrant(res.value) }
        : toErrorResult(res.error);
    },
    async workflows(orgId, actor, log) {
      const res = await service.workflows(orgId, actor, log);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.supportWorkflows,
        body: {
          expires_at: res.value.expiresAt.toISOString(),
          workflows: res.value.workflows.map((w) => ({
            workspace_id: w.workspaceId,
            id: w.id,
            name: w.name,
            status: w.status,
            published_version: w.publishedVersion,
            created_at: w.createdAt.toISOString(),
            updated_at: w.updatedAt.toISOString(),
          })),
        },
      };
    },
    async runs(orgId, actor, log) {
      const res = await service.runs(orgId, actor, log);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.supportRuns,
        body: { expires_at: res.value.expiresAt.toISOString(), runs: res.value.runs.map(toRun) },
      };
    },
    async run(p, actor, log) {
      const res = await service.run(p.orgId, p.workspaceId, p.runId, actor, log);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.supportRun,
        body: {
          expires_at: res.value.expiresAt.toISOString(),
          run: toRun(res.value.run),
          steps: res.value.steps.map(toStep),
        },
      };
    },
  };
}
