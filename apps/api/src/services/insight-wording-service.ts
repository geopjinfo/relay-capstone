import { AiDefaultRoute, RUN_KEY_SEAL_NAME } from '@relay/contract';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';
import type { AiRunKeyRepository, SecretReader, SettingsRepository, UnitOfWork } from '@relay/db';
import {
  SecretIntegrityError,
  SecretsUnavailableError,
  UpstreamError,
  type SecretCipher,
} from '@relay/engine';
import {
  checkWording,
  wordingMessages,
  type InsightWorder,
  type RouteChat,
  type WordingOutcome,
  WordingCutOffError,
} from '../lib/insight-wording.js';
import type { AiInsights } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import { DEFAULT_ROUTE_KEY } from './ai-default-route-service.js';

export interface WordingReads {
  readonly settings: Pick<SettingsRepository, 'get'>;
  readonly runKeys: Pick<AiRunKeyRepository, 'readSealed'>;
  readonly secretReads: Pick<SecretReader, 'key'>;
}

const StoredRoute = AiDefaultRoute.pick({ route: true });

/**
 * Words a weekly digest through the workspace's default route, as its run key (REQ-599 part
 * three, D-1744). It reads the route and the sealed key in one short transaction, opens the key
 * with none open, and makes one call. Every way it can't (no route, no key, the call fails, the
 * check refuses) keeps the template, with only the reason logged: never the key or the text.
 */
export function createInsightWorder(deps: {
  readonly uow: UnitOfWork<WordingReads>;
  readonly cipher: SecretCipher;
  readonly chat: RouteChat;
  readonly workspaceId: WorkspaceRef;
  readonly log: Logger;
}): InsightWorder {
  // Read at each use: a per-workspace loop runs this for one workspace at a time (REQ-715).
  const ws = (): string => workspaceOf(deps.workspaceId);
  const template = (reason: string): WordingOutcome => {
    deps.log.info({ workspace_id: ws(), reason }, 'ai insight digest kept its template summary');
    return { kind: 'template', reason };
  };

  const attempt = async (insights: AiInsights): Promise<WordingOutcome> => {
    const read = await deps.uow.transaction(async ({ settings, runKeys, secretReads }) => ({
      ok: true as const,
      route: (await settings.get(DEFAULT_ROUTE_KEY))?.value,
      sealed: await runKeys.readSealed(),
      key: await secretReads.key(ws()),
    }));
    const parsed = StoredRoute.safeParse(read.route);
    const route = parsed.success ? parsed.data.route : null;
    if (route === null) return template('no_default_route');
    if (read.sealed === null || read.key === null) return template('no_run_key');

    let apiKey: string;
    let dataKey: Buffer | undefined;
    try {
      dataKey = await deps.cipher.unwrap(ws(), read.key);
      apiKey = deps.cipher.open(
        dataKey,
        { workspaceId: ws(), name: RUN_KEY_SEAL_NAME, version: read.sealed.generation },
        read.sealed.ciphertext,
      );
    } catch (err) {
      if (err instanceof SecretsUnavailableError) return template('secrets_unavailable');
      if (err instanceof SecretIntegrityError) return template('run_key_unreadable');
      throw err;
    } finally {
      dataKey?.fill(0);
    }

    let text: string;
    try {
      text = await deps.chat.complete({ route, apiKey, messages: wordingMessages(insights) });
    } catch (err) {
      if (err instanceof WordingCutOffError) return template('refused:cut_off');
      // The error's own text can carry the provider's answer; only its name goes to the log.
      return template(`call_failed:${err instanceof UpstreamError ? err.code : 'error'}`);
    }
    const checked = checkWording(insights, text);
    if (!checked.ok) return template(`refused:${checked.reason}`);
    return { kind: 'worded', text: checked.text, route };
  };

  return {
    // The template is a correct summary, so nothing here may cost the week its digest: a failed
    // read or anything unforeseen keeps it too. Only the error's name is logged.
    async word(insights) {
      try {
        return await attempt(insights);
      } catch (err) {
        return template(`error:${err instanceof Error ? err.name : 'unknown'}`);
      }
    },
  };
}
