import { createHash } from 'node:crypto';
import type { AuditRepository, PromptRepository, PromptVersion, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface PromptRepositories {
  readonly prompts: Pick<PromptRepository, 'listCurrent' | 'history' | 'save'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** What controllers see of a prompt; they never import the db package. */
export type PromptView = PromptVersion;

export interface PromptService {
  list(): Promise<Result<readonly PromptVersion[]>>;
  history(name: string): Promise<Result<readonly PromptVersion[]>>;
  save(
    name: string,
    body: string,
    actor: string,
    source: AuditSource,
  ): Promise<Result<{ readonly prompt: PromptVersion; readonly created: boolean }>>;
}

/** A prompt version's address: the sha256 of its UTF-8 text, as the engine's pattern expects. */
export const promptHash = (body: string): string =>
  createHash('sha256').update(body, 'utf8').digest('hex');

const MAX_BYTES = 32_768;

/** The prompt registry (REQ-282). Publish reads it through the workflow service, never a run. */
export function createPromptService(deps: {
  readonly uow: UnitOfWork<PromptRepositories>;
}): PromptService {
  const { uow } = deps;
  return {
    list: () => uow.transaction(async (repos) => ok(await repos.prompts.listCurrent())),

    history: (name) =>
      uow.transaction(async (repos) => {
        const versions = await repos.prompts.history(name);
        return versions.length === 0 ? fail('not_found', `Prompt ${name} not found`) : ok(versions);
      }),

    save: (name, body, actor, source) =>
      uow.transaction(async (repos) => {
        // The contract counts UTF-16 units; the table's limit is bytes, so check what it checks.
        if (Buffer.byteLength(body, 'utf8') > MAX_BYTES)
          return fail(
            'invalid_request',
            `A prompt holds at most ${String(MAX_BYTES)} bytes of UTF-8`,
          );
        const saved = await repos.prompts.save(name, body, promptHash(body), actor);
        if (saved.created) {
          // The summary names the version and hash, never the text.
          await recordAudit(repos.audit, source, {
            area: 'workflows',
            action: 'prompt_saved',
            targetType: 'prompt',
            targetId: name,
            summary: { version: saved.prompt.version, hash: saved.prompt.hash },
          });
        }
        return ok(saved);
      }),
  };
}
