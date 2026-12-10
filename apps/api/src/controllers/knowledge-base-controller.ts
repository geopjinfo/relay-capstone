import type {
  ErrorBody,
  KbDocument as KbDocumentBody,
  KbDocumentList,
  KbDocumentUpload,
  KnowledgeBase as KnowledgeBaseBody,
  KnowledgeBaseList,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  KbDocument,
  KnowledgeBase,
  KnowledgeBaseService,
} from '../services/knowledge-base-service.js';
import { planWarningHeader } from '../services/plan-gate.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** A workspace's knowledge bases (REQ-475). */
export interface KnowledgeBaseController {
  list(): Promise<HttpResult<KnowledgeBaseList | ErrorBody>>;
  get(name: string): Promise<HttpResult<KnowledgeBaseBody | ErrorBody>>;
  create(name: string, source: AuditSource): Promise<HttpResult<KnowledgeBaseBody | ErrorBody>>;
  remove(name: string, source: AuditSource): Promise<HttpResult<KnowledgeBaseBody | ErrorBody>>;
  documents(name: string): Promise<HttpResult<KbDocumentList | ErrorBody>>;
  upload(
    name: string,
    body: KbDocumentUpload,
    source: AuditSource,
  ): Promise<HttpResult<KbDocumentBody | ErrorBody>>;
  removeDocument(
    name: string,
    id: string,
    source: AuditSource,
  ): Promise<HttpResult<KbDocumentList | ErrorBody>>;
}

const baseOf = (b: KnowledgeBase): KnowledgeBaseBody => ({
  name: b.name,
  embedding_model: b.embeddingModel,
  created_by: b.createdBy,
  created_at: b.createdAt.toISOString(),
});

const documentOf = (d: KbDocument): KbDocumentBody => ({
  id: d.id,
  title: d.title,
  source: d.source,
  bytes: d.bytes,
  chunk_count: d.chunkCount,
  created_by: d.createdBy,
  created_at: d.createdAt.toISOString(),
});

export function createKnowledgeBaseController(
  service: KnowledgeBaseService,
): KnowledgeBaseController {
  return {
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listKnowledgeBases,
        body: { knowledge_bases: res.value.map(baseOf) },
      };
    },
    async get(name) {
      const res = await service.get(name);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getKnowledgeBase, body: baseOf(res.value) };
    },
    async create(name, source) {
      const res = await service.create(name, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.createKnowledgeBase, body: baseOf(res.value) };
    },
    async remove(name, source) {
      const base = await service.get(name);
      if (!base.ok) return toErrorResult(base.error);
      const res = await service.remove(name, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.deleteKnowledgeBase, body: baseOf(base.value) };
    },
    async documents(name) {
      const res = await service.documents(name);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listKbDocuments,
        body: { documents: res.value.map(documentOf) },
      };
    },
    async upload(name, body, source) {
      const res = await service.upload(
        name,
        { title: body.title, source: body.source, text: body.text },
        source,
      );
      if (!res.ok) return toErrorResult(res.error);
      const { planWarning } = res.value;
      return {
        status: SUCCESS_STATUS.uploadKbDocument,
        body: documentOf(res.value),
        ...(planWarning === undefined ? {} : { headers: planWarningHeader(planWarning) }),
      };
    },
    async removeDocument(name, id, source) {
      const res = await service.removeDocument(name, id, source);
      if (!res.ok) return toErrorResult(res.error);
      const left = await service.documents(name);
      if (!left.ok) return toErrorResult(left.error);
      return {
        status: SUCCESS_STATUS.deleteKbDocument,
        body: { documents: left.value.map(documentOf) },
      };
    },
  };
}
