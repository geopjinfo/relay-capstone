import { createHash } from 'node:crypto';

/** Keys are stored as SHA-256 hex; a virtual key is long and random, so no salt is needed. */
export function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export interface VirtualKey {
  readonly id: string;
  readonly workspaceId?: string;
  readonly enabled: boolean;
  readonly allowedModels: readonly string[];
  readonly rpmLimit: number;
  readonly monthlyBudgetMicros: bigint;
}
