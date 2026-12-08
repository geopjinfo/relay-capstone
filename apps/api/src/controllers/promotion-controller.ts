import type {
  EnvironmentResponse,
  ErrorBody,
  PromotionBundle,
  PromotionPreview,
  Workflow,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import { promotedWire } from '../lib/promotion-definition.js';
import type { Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import type { IncomingBundle, PromotionService } from '../services/promotion-service.js';
import { toWorkflow } from './workflow-mappers.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface PromotionController {
  environment(): Res<EnvironmentResponse>;
  exportVersion(workflowId: string, version: number, source: AuditSource): Res<PromotionBundle>;
  preview(workflowId: string, bundle: PromotionBundle): Res<PromotionPreview>;
  publish(
    workflowId: string,
    body: {
      readonly bundle: PromotionBundle;
      readonly expected_version: number | null;
      readonly webhook_secret?: string | undefined;
    },
    ctx: {
      readonly actor: Actor | undefined;
      readonly log: Logger;
      readonly source: AuditSource;
      readonly clientIp: string;
    },
  ): Res<Workflow>;
}

const incoming = (b: PromotionBundle): IncomingBundle => ({
  environment: b.source.environment,
  workflowId: b.source.workflow_id,
  version: b.source.version,
  exportedBy: b.source.exported_by,
  definition: b.definition,
  definitionSha256: b.definition_sha256,
  secrets: b.needs.secrets,
  connections: b.needs.connections,
});

/** Promotion between deployments (REQ-590). */
export function createPromotionController(service: PromotionService): PromotionController {
  return {
    environment: () =>
      Promise.resolve({
        status: SUCCESS_STATUS.getEnvironment,
        body: { environment: service.environment() },
      }),
    async exportVersion(workflowId, version, source) {
      const res = await service.exportVersion(workflowId, version, source);
      if (!res.ok) return toErrorResult(res.error);
      const e = res.value;
      return {
        status: SUCCESS_STATUS.exportPromotion,
        body: {
          format: 'relay.promotion/1',
          source: {
            environment: e.environment,
            workflow_id: e.workflowId,
            version: e.version,
            exported_at: e.exportedAt.toISOString(),
            exported_by: e.exportedBy,
          },
          definition: promotedWire(e.definition),
          definition_sha256: e.definitionSha256,
          needs: { secrets: [...e.secrets], connections: [...e.connections] },
        },
      };
    },
    async preview(workflowId, bundle) {
      const res = await service.preview(workflowId, incoming(bundle));
      if (!res.ok) return toErrorResult(res.error);
      const p = res.value;
      return {
        status: SUCCESS_STATUS.previewPromotion,
        body: {
          workflow_id: p.workflowId,
          from_environment: p.from,
          to_environment: p.to,
          serving_version: p.servingVersion,
          changes: p.changes.map((c) => ({ ...c, path: [...c.path] })),
          needs: {
            secrets: p.secrets.map((n) => ({ ...n })),
            connections: p.connections.map((n) => ({ ...n })),
          },
          managed_in_git: p.managedInGit,
          needs_webhook_secret: p.needsWebhookSecret,
          ready: p.ready,
        },
      };
    },
    async publish(workflowId, body, ctx) {
      const res = await service.publish(workflowId, incoming(body.bundle), {
        expectedVersion: body.expected_version,
        webhookSecret: body.webhook_secret ?? null,
        ...ctx,
      });
      return res.ok
        ? {
            status: SUCCESS_STATUS.publishPromotion,
            body: toWorkflow(res.value.workflow, res.value.warnings),
          }
        : toErrorResult(res.error);
    },
  };
}
