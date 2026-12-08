import { z } from 'zod';
import type { ExternalKeyView } from '../services/ports.js';
import { ExternalKeyInput, type ExternalKeys } from '../services/external-keys.js';

export interface KeyReply {
  readonly status: number;
  readonly body: unknown;
}

export interface ExternalKeyController {
  list(workspaceId: string): Promise<KeyReply>;
  mint(workspaceId: string, body: unknown): Promise<KeyReply>;
  revoke(workspaceId: string, keyId: string): Promise<KeyReply>;
}

const Workspace = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
const KeyId = z.string().regex(/^ext_[0-9a-f-]{36}$/);
const fail = (status: number, code: string, message: string): KeyReply => ({
  status,
  body: { error: { code, message } },
});

const viewBody = (v: ExternalKeyView) => ({
  id: v.id,
  label: v.label,
  routes: v.routes,
  rpm_limit: v.rpmLimit,
  monthly_budget_micros: v.monthlyBudgetMicros.toString(),
  spent_this_month_micros: v.spentMicros.toString(),
  created_at: v.createdAt,
  revoked_at: v.revokedAt,
});

/** REQ-423: validates the admin API's input and shapes its answers; the key leaves only on mint. */
export function createExternalKeyController(service: ExternalKeys): ExternalKeyController {
  return {
    async list(workspaceId) {
      const scope = Workspace.safeParse(workspaceId);
      if (!scope.success) return fail(400, 'invalid_request', 'invalid workspace');
      return { status: 200, body: { keys: (await service.list(scope.data)).map(viewBody) } };
    },
    async mint(workspaceId, body) {
      const scope = Workspace.safeParse(workspaceId);
      const input = ExternalKeyInput.safeParse(body);
      if (!scope.success || !input.success)
        return fail(400, 'invalid_request', 'invalid gateway key request');
      const out = await service.mint(scope.data, input.data);
      if (out.kind === 'unknown_route')
        return fail(400, 'unknown_route', `route ${out.route} is not served for this workspace`);
      if (out.kind === 'key_limit')
        return fail(409, 'key_limit_reached', 'the workspace has reached its gateway key limit');
      return { status: 201, body: { ...viewBody(out.view), key: out.key } };
    },
    async revoke(workspaceId, keyId) {
      const scope = Workspace.safeParse(workspaceId);
      const id = KeyId.safeParse(keyId);
      if (!scope.success || !id.success) return fail(400, 'invalid_request', 'invalid gateway key');
      const out = await service.revoke(scope.data, id.data);
      return out === undefined
        ? fail(404, 'not_found', 'key not found')
        : { status: 200, body: viewBody(out) };
    },
  };
}
