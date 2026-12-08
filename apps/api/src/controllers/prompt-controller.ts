import type {
  ErrorBody,
  Prompt,
  PromptHistory,
  PromptList,
  SavePromptRequest,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { PromptService, PromptView } from '../services/prompt-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface PromptController {
  list(): Res<PromptList>;
  history(name: string): Res<PromptHistory>;
  save(name: string, body: SavePromptRequest, actor: string, source: AuditSource): Res<Prompt>;
}

const toWire = (p: PromptView): Prompt => ({
  name: p.name,
  version: p.version,
  hash: p.hash,
  body: p.body,
  created_by: p.createdBy,
  created_at: p.createdAt.toISOString(),
});

export function createPromptController(service: PromptService): PromptController {
  return {
    async list() {
      const res = await service.list();
      return res.ok
        ? { status: SUCCESS_STATUS.listPrompts, body: { prompts: res.value.map(toWire) } }
        : toErrorResult(res.error);
    },
    async history(name) {
      const res = await service.history(name);
      return res.ok
        ? {
            status: SUCCESS_STATUS.getPromptHistory,
            body: { name, versions: res.value.map(toWire) },
          }
        : toErrorResult(res.error);
    },
    async save(name, body, actor, source) {
      const res = await service.save(name, body.body, actor, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: res.value.created
          ? SUCCESS_STATUS.createPromptVersion
          : SUCCESS_STATUS.keepPromptVersion,
        body: toWire(res.value.prompt),
      };
    },
  };
}
