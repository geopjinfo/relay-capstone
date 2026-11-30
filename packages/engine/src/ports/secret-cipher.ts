/** A workspace data key as stored: wrapped by the KEK `kekId` names (REQ-223). */
export interface WrappedKey {
  readonly kekId: string;
  readonly wrappedKey: Buffer;
}

/** Which secret version a sealed value belongs to; sealing binds the value to it. */
export interface SecretRef {
  readonly workspaceId: string;
  readonly name: string;
  readonly version: number;
}

/**
 * The workspace key or a sealed value didn't open: its KEK isn't configured, the bytes changed,
 * or the key service is down. The api answers 503 and the worker fails the step as retryable,
 * never as `snapshot_mismatch` (REQ-223).
 */
export class SecretsUnavailableError extends Error {
  override readonly name = 'SecretsUnavailableError';
}

/**
 * Envelope encryption for the secrets store (REQ-223, D-310). The local implementation in
 * packages/clients holds KEKs from config; a KMS one implements the same members. Data keys come
 * back in the clear: callers zero them once done.
 */
export interface SecretCipher {
  /** The KEK new wraps use; a stored key under any other id is due a rewrap. */
  readonly currentKekId: string;
  newKey(workspaceId: string): Promise<{ readonly dataKey: Buffer; readonly wrapped: WrappedKey }>;
  /** Throws SecretsUnavailableError when the key can't be unwrapped. */
  unwrap(workspaceId: string, wrapped: WrappedKey): Promise<Buffer>;
  /** The same data key wrapped under the current KEK. */
  rewrap(workspaceId: string, dataKey: Buffer): Promise<WrappedKey>;
  seal(dataKey: Buffer, ref: SecretRef, value: string): Buffer;
  /** Throws SecretsUnavailableError when the value doesn't open under `ref`. */
  open(dataKey: Buffer, ref: SecretRef, sealed: Buffer): string;
}
