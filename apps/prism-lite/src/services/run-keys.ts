import { randomBytes } from 'node:crypto';
import { hashKey } from '../domain/keys.js';
import type { RunKeyRepository } from '../repositories/run-key-repository.js';

export interface MintedRunKey {
  readonly keyId: string;
  /** Shown once; the gateway keeps only its hash. */
  readonly key: string;
}

/** Each workspace's one gateway key for Relay's runs (REQ-416, ADR-0006). */
export function createRunKeys(deps: {
  readonly repo: RunKeyRepository;
  readonly limits: { readonly rpmLimit: number; readonly monthlyBudgetMicros: number };
  readonly random?: (bytes: number) => Buffer;
}) {
  const random = deps.random ?? randomBytes;
  return {
    /** Mints a new key for the workspace; the one it replaces stops working on its next call. */
    async mint(workspaceId: string): Promise<MintedRunKey> {
      const key = `prk_${random(32).toString('base64url')}`;
      const keyId = await deps.repo.set(workspaceId, hashKey(key), deps.limits);
      return { keyId, key };
    },
  };
}

export type RunKeys = ReturnType<typeof createRunKeys>;
