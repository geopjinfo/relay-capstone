import { createHash } from 'node:crypto';

/** Keys are stored as SHA-256 hex; a virtual key is long and random, so no salt is needed. */
export function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/**
 * What a key may use beyond one plain pass (REQ-520). The database holds `relay` keys to
 * RELAY_KEY_POLICY, so Relay's calls stay one pass with no semantic cache and no streaming.
 */
/** In a key's allowed models: any route of the key's own workspace, by name (REQ-416). */
export const ANY_ROUTE = '@routes';

export interface KeyPolicy {
  readonly origin: 'relay' | 'showcase';
  readonly maxRetries: number;
  readonly semanticCache: boolean;
  readonly stream: boolean;
}

export const RELAY_KEY_POLICY: KeyPolicy = Object.freeze({
  origin: 'relay',
  maxRetries: 0,
  semanticCache: false,
  stream: false,
});

export interface VirtualKey {
  readonly id: string;
  readonly workspaceId?: string;
  readonly enabled: boolean;
  readonly allowedModels: readonly string[];
  readonly rpmLimit: number;
  readonly monthlyBudgetMicros: bigint;
  readonly policy: KeyPolicy;
}
