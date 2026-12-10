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
 * The workspace key can't be reached: its KEK isn't configured, or the key service is down. The
 * api answers 503 and the worker fails the step as retryable, never as `snapshot_mismatch`
 * (REQ-223). Retrying can help: an operator restores the KEK, or the key service comes back.
 */
export class SecretsUnavailableError extends Error {
  override readonly name = 'SecretsUnavailableError';
}

/**
 * The workspace's data key was destroyed (REQ-763): nothing sealed under it opens again, and no
 * write may give the workspace a new one. Only an org being deleted is shredded. It is a
 * SecretsUnavailableError, so every path that already answers a missing key (the api's 503
 * `secrets_unavailable`, the worker's failed step) answers this the same way.
 */
export class WorkspaceKeyShreddedError extends SecretsUnavailableError {
  constructor(readonly workspaceId: string) {
    super(`workspace ${workspaceId}'s data key was shredded`);
  }
}

/**
 * The key was found but the bytes don't authenticate: a wrapped key or a sealed value was changed
 * or moved to another workspace, name or version. Retrying can't help, so the worker fails the
 * step permanently and the api answers 500.
 */
export class SecretIntegrityError extends Error {
  override readonly name = 'SecretIntegrityError';
}

/**
 * Envelope encryption for the secrets store (REQ-223, D-310). The local implementation in
 * packages/clients holds KEKs from config; a KMS one implements the same members. Data keys come
 * back in the clear: callers zero them once done.
 */
export interface SecretCipher {
  /** The KEK new wraps use; a stored key under any other id is due a rewrap. */
  readonly currentKekId: string;
  /**
   * The KEK new wraps use for a workspace of `orgId` (REQ-763): the org's own KEK when it has
   * one, else `currentKekId`. Absent on a cipher without per-org KEKs.
   */
  readonly kekIdFor?: (orgId: string) => string;
  /** `orgId` picks the org's own KEK when the cipher has one for it. */
  newKey(
    workspaceId: string,
    orgId?: string,
  ): Promise<{ readonly dataKey: Buffer; readonly wrapped: WrappedKey }>;
  /**
   * Throws SecretsUnavailableError when the KEK or the key service can't be reached, and
   * SecretIntegrityError when the wrapped key doesn't authenticate.
   */
  unwrap(workspaceId: string, wrapped: WrappedKey): Promise<Buffer>;
  /**
   * The same data key wrapped under the current KEK, or `orgId`'s own one; throws
   * SecretsUnavailableError on an outage.
   */
  rewrap(workspaceId: string, dataKey: Buffer, orgId?: string): Promise<WrappedKey>;
  seal(dataKey: Buffer, ref: SecretRef, value: string): Buffer;
  /** Throws SecretIntegrityError when the value doesn't open under `ref`. */
  open(dataKey: Buffer, ref: SecretRef, sealed: Buffer): string;
}
