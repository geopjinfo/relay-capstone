import type { RuntimeSettingKey, SettingKey } from '@relay/contract';
import type { AuthTrail } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import type { createSettingsService } from '../services/settings-service.js';
import { toErrorResult } from './http-result.js';

const denied = toErrorResult({
  code: 'forbidden',
  message: 'Settings require a workspace admin session or an API key with settings:manage',
});

export function createSettingsController(service: ReturnType<typeof createSettingsService>) {
  return {
    async list(actor: Actor | undefined) {
      if (!service.allows(actor)) return denied;
      return { status: 200, body: await service.list() };
    },
    async limits(actor: Actor | undefined) {
      if (!service.allows(actor)) return denied;
      return { status: 200, body: await service.limits() };
    },
    async exportDocument(actor: Actor | undefined) {
      if (!service.allows(actor)) return denied;
      return { status: 200, body: await service.exportDocument() };
    },
    async importDocument(body: unknown, actor: Actor | undefined, log: Logger, trail: AuthTrail) {
      const result = await service.importDocument(body, actor, log, trail);
      return result.ok ? { status: 200, body: result.value } : toErrorResult(result.error);
    },
    async get(key: SettingKey, actor: Actor | undefined) {
      if (!service.allows(actor)) return denied;
      return { status: 200, body: await service.get(key) };
    },
    async put(
      key: SettingKey,
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ) {
      const result = await service.put(key, body, actor, log, trail);
      return result.ok ? { status: 200, body: result.value } : toErrorResult(result.error);
    },
    async history(key: RuntimeSettingKey, actor: Actor | undefined) {
      if (!service.allows(actor)) return denied;
      return { status: 200, body: await service.history(key) };
    },
    async rollback(
      key: RuntimeSettingKey,
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ) {
      const result = await service.rollback(key, body, actor, log, trail);
      return result.ok ? { status: 200, body: result.value } : toErrorResult(result.error);
    },
    async rollbackSection(body: unknown, actor: Actor | undefined, log: Logger, trail: AuthTrail) {
      const result = await service.rollbackSection(body, actor, log, trail);
      return result.ok ? { status: 200, body: result.value } : toErrorResult(result.error);
    },
    async putOrg(
      key: RuntimeSettingKey,
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ) {
      const result = await service.putOrg(key, body, actor, log, trail);
      return result.ok ? { status: 200, body: result.value } : toErrorResult(result.error);
    },
  };
}
