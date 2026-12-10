import type { KnowledgePassage, KnowledgeRef, KnowledgeSource } from '@relay/engine';
import type { Kysely } from 'kysely';
import { withWorkspace } from '../datasource/workspace-session.js';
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
export function createKnowledgeReader(
  db: Kysely<Database>,
  workspaceOf?: () => string,
): KnowledgeReader {
  const repo = (ex: Kysely<Database>, ref: KnowledgeRef) =>
    createKnowledgeBaseRepository(ex, { workspaceId: ref.workspaceId });
  // REQ-714: under the worker's policies each read runs in a transaction naming its workspace.
  const read = <T>(fn: (ex: Kysely<Database>) => Promise<T>): Promise<T> =>
    workspaceOf === undefined ? fn(db) : withWorkspace(db, workspaceOf(), fn);
  const failure = (err: unknown): never => {
    throw asDatabaseFailure(err);
  };
  return {
    available: () => repo(db, { workspaceId: '', knowledgeBase: '' }).available(),
    async model(ref) {
      const base = await read((ex) => repo(ex, ref).get(ref.knowledgeBase)).catch(failure);
      return base?.embeddingModel ?? null;
    },
    async nearest(ref, vector, k): Promise<KnowledgePassage[]> {
      const rows = await read((ex) => repo(ex, ref).nearest(ref.knowledgeBase, vector, k)).catch(
        failure,
      );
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
