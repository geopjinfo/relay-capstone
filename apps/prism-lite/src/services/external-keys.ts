import { z } from 'zod';
import { hashKey, mintExternalKey } from '../domain/keys.js';
import type { ExternalKeyRepository, ExternalKeyView } from '../domain/ports.js';

/**
 * Active external keys per workspace; revoked ones don't count (D-1610). The database function
 * prism.mint_external_key holds the same number, so the gateway login can't raise it.
 */
export const MAX_ACTIVE_EXTERNAL_KEYS = 20;

/** A million dollars a month, in micro-dollars. */
export const MAX_MONTHLY_BUDGET_MICROS = 1_000_000_000_000n;

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const n = text.charCodeAt(i);
    if (n < 0x20 || (n >= 0x7f && n <= 0x9f)) return true;
  }
  return false;
}

// The same shape as a provider connection's route selector (`<connection>/<model>`), bounded.
const Route = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/);

export const ExternalKeyInput = z.strictObject({
  // Control characters would reach logs and the console as-is, and a NUL fails in Postgres.
  label: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((l) => !hasControl(l), {
      error: 'label must not hold control characters',
    }),
  routes: z
    .array(Route)
    .min(1)
    .max(20)
    .refine((r) => new Set(r).size === r.length, { error: 'routes must not repeat' }),
  rpm_limit: z.number().int().min(1).max(10_000),
  // Integer micro-dollars, as everywhere in the gateway; at most a million dollars a month.
  monthly_budget_micros: z
    .string()
    .regex(/^\d{1,13}$/)
    .transform(BigInt)
    .refine((v) => v <= MAX_MONTHLY_BUDGET_MICROS, { error: 'at most 1000000000000 micros' }),
});
export type ExternalKeyInput = z.infer<typeof ExternalKeyInput>;

export interface ExternalKeysDeps {
  readonly repo: ExternalKeyRepository;
  /** Whether the workspace can serve this route now: its provider connection resolves it. */
  readonly routeExists: (workspaceId: string, route: string) => Promise<boolean>;
  readonly newId: () => string;
}

export type MintResult =
  | { readonly kind: 'minted'; readonly key: string; readonly view: ExternalKeyView }
  | { readonly kind: 'unknown_route'; readonly route: string }
  | { readonly kind: 'key_limit' };

export interface ExternalKeys {
  mint(workspaceId: string, input: ExternalKeyInput): Promise<MintResult>;
  list(workspaceId: string): Promise<readonly ExternalKeyView[]>;
  revoke(workspaceId: string, id: string): Promise<ExternalKeyView | undefined>;
}

/**
 * Keys for apps outside Relay (REQ-423). The plain key exists only in the mint result: the
 * gateway keeps its hash, and nothing here logs either.
 */
export function createExternalKeys(deps: ExternalKeysDeps): ExternalKeys {
  return {
    async mint(workspaceId, input) {
      for (const route of input.routes) {
        if (!(await deps.routeExists(workspaceId, route))) return { kind: 'unknown_route', route };
      }
      const key = mintExternalKey();
      const out = await deps.repo.insert({
        id: `ext_${deps.newId()}`,
        workspaceId,
        keyHash: hashKey(key),
        label: input.label,
        routes: input.routes,
        rpmLimit: input.rpm_limit,
        monthlyBudgetMicros: input.monthly_budget_micros,
      });
      return out === 'key_limit' ? { kind: 'key_limit' } : { kind: 'minted', key, view: out };
    },
    list: (workspaceId) => deps.repo.list(workspaceId),
    revoke: (workspaceId, id) => deps.repo.revoke(workspaceId, id),
  };
}
