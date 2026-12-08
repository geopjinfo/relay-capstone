import type { KnowledgePassage, KnowledgeRef, KnowledgeSource } from '@relay/engine';
import type { Kysely } from 'kysely';
import { asDatabaseFailure } from '../datasource/unit-of-work.js';
import type { Database } from '../schema/tables.js';
import { createKnowledgeBaseRepository } from './knowledge-base-repository.js';

/** The worker's knowledge source, plus whether the tables exist at all. */
export interface KnowledgeReader extends KnowledgeSource {
  /** False on a server without pgvector, where migration 0105 skipped the tables. */
  available(): Promise<boolean>;
}

/**
 * The worker's read of knowledge bases (REQ-475, D-1665): scoped to the run's workspace on every
 * call, since the worker role reads across workspaces. A lost connection or similar database
 * failure becomes a DatabaseFailureError, so the step hands its lease back instead of failing.
 */
export function createKnowledgeReader(db: Kysely<Database>): KnowledgeReader {
  const repo = (ref: KnowledgeRef) =>
    createKnowledgeBaseRepository(db, { workspaceId: ref.workspaceId });
  const failure = (err: unknown): never => {
    throw asDatabaseFailure(err);
  };
  return {
    available: () => repo({ workspaceId: '', knowledgeBase: '' }).available(),
    async model(ref) {
      const base = await repo(ref).get(ref.knowledgeBase).catch(failure);
      return base?.embeddingModel ?? null;
    },
    async nearest(ref, vector, k): Promise<KnowledgePassage[]> {
      const rows = await repo(ref).nearest(ref.knowledgeBase, vector, k).catch(failure);
      return rows.map((r) => ({
        documentId: r.documentId,
        chunk: r.seq,
        text: r.text,
        title: r.title,
        source: r.source,
        distance: r.distance,
      }));
    },
  };
}
