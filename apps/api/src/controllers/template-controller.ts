import type {
  ErrorBody,
  TemplateDetail,
  TemplateInstantiateRequest,
  TemplateInstantiateResponse,
  TemplateList,
  TemplateListQuery,
  TemplateSummary,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ServedTemplate, TemplateService } from '../services/template-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toWorkflow } from './workflow-mappers.js';

type Res<T> = HttpResult<T | ErrorBody>;

/** Workflow templates (REQ-341). */
export interface TemplateController {
  list(query: TemplateListQuery): Promise<Res<TemplateList>>;
  get(id: string): Promise<Res<TemplateDetail>>;
  thumbnail(id: string): Promise<Res<string>>;
  simulate(id: string, sample: string, log: Logger): Promise<Res<string>>;
  instantiate(
    id: string,
    body: TemplateInstantiateRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<Res<TemplateInstantiateResponse>>;
}

function toSummary({ manifest, source }: ServedTemplate): TemplateSummary {
  const { definition } = manifest;
  return {
    id: manifest.id,
    name: definition.name,
    description: definition.description ?? null,
    why: manifest.why ?? null,
    trigger_type: definition.trigger.type,
    step_count: definition.nodes.length,
    step_types: [...new Set(definition.nodes.map((n) => n.type))].sort(),
    fields: manifest.fields.map((f) => ({ label: f.label, pointer: f.pointer })),
    samples: manifest.samples.map((s) => ({ name: s.name, expected_status: s.expected_status })),
    showcase: manifest.showcase ?? null,
    ...(source === 'workspace' ? { source } : {}),
  };
}

export function createTemplateController(service: TemplateService): TemplateController {
  return {
    async list(query) {
      const res = await service.list(query);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listTemplates,
        body: { templates: res.value.map(toSummary) },
      };
    },
    async get(id) {
      const res = await service.get(id);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.getTemplate,
        body: {
          ...toSummary(res.value),
          definition: res.value.manifest.definition,
        },
      };
    },
    async thumbnail(id) {
      const res = await service.get(id);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.getTemplate,
        body: res.value.thumbnail,
        // Drawn from a definition, escaped, and served under a sandbox CSP that stops any script.
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'content-security-policy': "default-src 'none'; sandbox",
          'cache-control': 'private, max-age=300',
        },
      };
    },
    async simulate(id, sample, log) {
      const res = await service.simulate(id, sample, log);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.simulateTemplate,
        body: res.value.map((e) => `${JSON.stringify(e)}\n`).join(''),
        headers: {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
        },
      };
    },
    async instantiate(id, body, log, source) {
      const res = await service.instantiate(id, body, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.instantiateTemplate,
        body: { workflow: toWorkflow(res.value.workflow), webhook_secret: res.value.webhookSecret },
        headers: { 'cache-control': 'no-store' },
      };
    },
  };
}
