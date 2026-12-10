import { KNOWLEDGE_BASE_LIMITS } from '@relay/contract';
import type {
  AuditRepository,
  KbDocument,
  KnowledgeBase,
  KnowledgeBaseRepository,
  UnitOfWork,
} from '@relay/db';
import {
  chunkText,
  isUsableEmbedding,
  MAX_CHUNKS,
  UpstreamError,
  type Embedder,
} from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { AiKeyRequiredError, aiKeyRequired, type OperatorKeyGate } from './operator-ai-key.js';
import { fail, ok, type Result } from './result.js';

export type { KbDocument, KnowledgeBase } from '@relay/db';

/** One upload's whole embedding budget; each provider request has its own, shorter timeout. */
export const UPLOAD_EMBED_DEADLINE_MS = 120_000;

export interface KnowledgeBaseRepos {
  readonly knowledgeBases: KnowledgeBaseRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface KbUpload {
  readonly title: string;
  readonly source: string | null;
  readonly text: string;
}

/** A workspace's knowledge bases (REQ-475, D-1664). */
export interface KnowledgeBaseService {
  list(): Promise<Result<readonly KnowledgeBase[]>>;
  get(name: string): Promise<Result<KnowledgeBase>>;
  create(name: string, source: AuditSource): Promise<Result<KnowledgeBase>>;
  remove(name: string, source: AuditSource): Promise<Result<null>>;
  documents(name: string): Promise<Result<readonly KbDocument[]>>;
  upload(name: string, doc: KbUpload, source: AuditSource): Promise<Result<KbDocument>>;
  removeDocument(name: string, id: string, source: AuditSource): Promise<Result<null>>;
}

const notFound = <T>(name: string): Result<T> =>
  fail('not_found', `knowledge base ${name} not found`);

const modelMismatch = <T>(base: KnowledgeBase, model: string): Result<T> =>
  fail(
    'embedding_model_mismatch',
    `knowledge base ${base.name} was made with ${base.embeddingModel}, and this api embeds with ${model}`,
  );

const principalOf = (source: AuditSource): string | null =>
  source.actorType === 'demo_token' ? null : source.actorId;

export function createKnowledgeBaseService(deps: {
  readonly uow: UnitOfWork<KnowledgeBaseRepos>;
  readonly embedder: Embedder;
  /** Tests shorten it. */
  readonly embedDeadlineMs?: number;
  /**
   * Multi mode with a real embeddings key (REQ-754): an upload embeds only on a plan that grants
   * the operator's key, and its tokens are booked. Absent in single mode and for the mock embedder.
   */
  readonly operatorKey?: OperatorKeyGate;
  /** Told of every failed embedding with the provider's own error, which the caller never sees. */
  readonly onEmbedFailure?: (err: unknown, base: string) => void;
}): KnowledgeBaseService {
  const model = deps.embedder.model;
  return {
    async list() {
      return deps.uow.transaction(async ({ knowledgeBases }) =>
        ok(await knowledgeBases.list(KNOWLEDGE_BASE_LIMITS.basesPerWorkspace)),
      );
    },

    async get(name) {
      return deps.uow.transaction(async ({ knowledgeBases }): Promise<Result<KnowledgeBase>> => {
        const base = await knowledgeBases.get(name);
        return base === null ? notFound(name) : ok(base);
      });
    },

    async create(name, source) {
      return deps.uow.transaction(
        async ({ knowledgeBases, audit }): Promise<Result<KnowledgeBase>> => {
          // Two creates at once can both pass the count; 50 is a soft bound on clutter, not a quota.
          const existing = await knowledgeBases.list(KNOWLEDGE_BASE_LIMITS.basesPerWorkspace);
          if (existing.some((b) => b.name === name))
            return fail('knowledge_base_exists', `knowledge base ${name} already exists`);
          if (existing.length >= KNOWLEDGE_BASE_LIMITS.basesPerWorkspace)
            return fail(
              'knowledge_base_limit_reached',
              `the workspace already keeps ${String(KNOWLEDGE_BASE_LIMITS.basesPerWorkspace)} knowledge bases`,
            );
          const made = await knowledgeBases.create(name, model, principalOf(source));
          if (made === null)
            return fail('knowledge_base_exists', `knowledge base ${name} already exists`);
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'knowledge_base_created',
            targetType: 'knowledge_base',
            targetId: name,
            summary: { name, embedding_model: model },
          });
          return ok(made);
        },
      );
    },

    async remove(name, source) {
      return deps.uow.transaction(async ({ knowledgeBases, audit }): Promise<Result<null>> => {
        if (!(await knowledgeBases.remove(name))) return notFound(name);
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'knowledge_base_deleted',
          targetType: 'knowledge_base',
          targetId: name,
          summary: { name },
        });
        return ok(null);
      });
    },

    async documents(name) {
      return deps.uow.transaction(
        async ({ knowledgeBases }): Promise<Result<readonly KbDocument[]>> => {
          if ((await knowledgeBases.get(name)) === null) return notFound(name);
          return ok(await knowledgeBases.documents(name, KNOWLEDGE_BASE_LIMITS.listed));
        },
      );
    },

    async upload(name, doc, source) {
      const read = await deps.uow.transaction(
        async ({ knowledgeBases }): Promise<Result<KnowledgeBase>> => {
          const base = await knowledgeBases.get(name);
          return base === null ? notFound(name) : ok(base);
        },
      );
      if (!read.ok) return read;
      const before = read.value;
      if (before.embeddingModel !== model) return modelMismatch(before, model);
      const chunks = chunkText(doc.text);
      // 1 MiB makes a few hundred chunks at most, far under the table's 2,000.
      if (chunks === null)
        throw new Error(`a document of at most 1 MiB made over ${String(MAX_CHUNKS)} chunks`);
      if (chunks.length === 0) return fail('invalid_request', 'the document holds no text');
      if (deps.operatorKey !== undefined && !(await deps.operatorKey.granted()))
        return aiKeyRequired(new AiKeyRequiredError('Embedding a knowledge-base document'));
      // Embedded outside any transaction: a slow provider never holds a connection or a lock.
      let vectors: number[][];
      let promptTokens = 0;
      try {
        vectors = await deps.embedder.embed(
          chunks,
          AbortSignal.timeout(deps.embedDeadlineMs ?? UPLOAD_EMBED_DEADLINE_MS),
          (tokens) => {
            promptTokens += tokens;
          },
        );
      } catch (err) {
        if (!(err instanceof UpstreamError) && !isAbort(err)) throw err;
        deps.onEmbedFailure?.(err, name);
        return embedFailed(err);
      } finally {
        // Booked whatever happens next: the batches the provider answered were spent.
        if (deps.operatorKey !== undefined && promptTokens > 0)
          await deps.operatorKey.book({
            origin: 'embedding',
            ref: name,
            model,
            promptTokens,
            completionTokens: 0,
          });
      }
      // A provider that answered but not with one usable vector per chunk is the provider's fault.
      const usable = vectors.length === chunks.length && vectors.every(isUsableEmbedding);
      if (!usable) {
        deps.onEmbedFailure?.(new Error('the embedder returned unusable vectors'), name);
        return fail(
          'embedding_upstream_failed',
          'the embeddings provider returned vectors that are missing, the wrong size, all zeros or not finite',
        );
      }
      return deps.uow.transaction(
        async ({ knowledgeBases, audit }): Promise<Result<KbDocument>> => {
          // Share-locked, so the base can't be removed before the insert. A base removed, or removed
          // and made again, while we embedded is not the one the caller uploaded to.
          const base = await knowledgeBases.getForWrite(name);
          if (base === null || base.createdAt.getTime() !== before.createdAt.getTime())
            return fail(
              'not_found',
              `knowledge base ${name} was removed while the document was embedded`,
            );
          if (base.embeddingModel !== model) return modelMismatch(base, model);
          const stored = await knowledgeBases.addDocument(
            name,
            {
              title: doc.title,
              source: doc.source,
              bytes: new TextEncoder().encode(doc.text).length,
              chunks: chunks.map((text, i) => ({ text, embedding: vectors[i] ?? [] })),
            },
            principalOf(source),
          );
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'knowledge_base_document_added',
            targetType: 'knowledge_base',
            targetId: name,
            summary: {
              name,
              document_id: stored.id,
              title: doc.title,
              bytes: stored.bytes,
              chunks: stored.chunkCount,
            },
          });
          return ok(stored);
        },
      );
    },

    async removeDocument(name, id, source) {
      return deps.uow.transaction(async ({ knowledgeBases, audit }): Promise<Result<null>> => {
        if (!(await knowledgeBases.removeDocument(name, id)))
          return fail('not_found', `document ${id} not found in knowledge base ${name}`);
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'knowledge_base_document_deleted',
          targetType: 'knowledge_base',
          targetId: name,
          summary: { name, document_id: id },
        });
        return ok(null);
      });
    },
  };
}

/** What the caller learns: the kind of failure and the status, never the provider's text. */
function embedFailed<T>(err: unknown): Result<T> {
  const why =
    err instanceof UpstreamError
      ? err.status === undefined
        ? err.code
        : `${err.code}, status ${String(err.status)}`
      : 'timed out';
  return fail(
    'embedding_upstream_failed',
    `embedding the document failed (${why}); nothing was stored`,
  );
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}
