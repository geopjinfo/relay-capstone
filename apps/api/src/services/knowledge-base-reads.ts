import type { KnowledgeBaseRepository, UnitOfWork } from '@relay/db';
import type { Logger } from 'pino';
import { ok } from './result.js';

/** Bases one publish checks; a definition naming more runs the rest unchecked, like operations. */
export const MAX_KNOWLEDGE_BASE_READS = 20;

/**
 * Whether each knowledge base retrieve nodes name exists, read in one short transaction before
 * publish's own (REQ-475, D-1665). A failed read logs and returns nothing, so publish goes on
 * unchecked and the step still fails at run time; it never blocks publishing on these tables.
 */
export function knowledgeBaseReads(
  uow: UnitOfWork<{ knowledgeBases: Pick<KnowledgeBaseRepository, 'get'> }>,
  log: Logger,
): (names: readonly string[]) => Promise<ReadonlyMap<string, boolean>> {
  return async (names) => {
    try {
      const res = await uow.transaction(async ({ knowledgeBases }) => {
        const found = new Map<string, boolean>();
        for (const name of names.slice(0, MAX_KNOWLEDGE_BASE_READS))
          found.set(name, (await knowledgeBases.get(name)) !== null);
        return ok(found);
      });
      if (res.ok) return res.value;
      log.warn('publish could not read the knowledge bases');
      return new Map();
    } catch (err) {
      log.warn({ err }, 'publish could not read the knowledge bases');
      return new Map();
    }
  };
}
