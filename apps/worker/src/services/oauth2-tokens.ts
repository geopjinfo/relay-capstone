import { randomUUID } from 'node:crypto';
import type { ConnectionGrantRepository, ConnectionTokenRepository, UnitOfWork } from '@relay/db';
import {
  connectionGrantRef,
  connectionTokenRef,
  UpstreamError,
  type OpenedConnection,
  type SecretCipher,
  type StepResult,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';

type Failed = Extract<StepResult, { kind: 'failed' }>;

/** What a token endpoint gave: the token and how long it lives. */
export interface IssuedToken {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
  readonly refreshToken?: string;
}

/** A refresh's answer: new tokens, or the provider refusing the refresh token for good. */
export type RefreshOutcome =
  { readonly kind: 'issued'; readonly token: IssuedToken } | { readonly kind: 'invalid_grant' };

/** Uses a consent's refresh token; the clients' refreshAccessToken in production. */
export type RefreshToken = (
  config: Readonly<Record<string, string>>,
  clientSecret: string,
  refreshToken: string,
  signal: AbortSignal,
) => Promise<RefreshOutcome>;

export type TokenOutcome =
  | {
      readonly ok: true;
      readonly token: string;
      /** The stored copy this token is, so a 401 can expire that copy only; null when not stored. */
      readonly stored: Buffer | null;
    }
  | { readonly ok: false; readonly result: Failed };

/** Which stored token a step sent, so a 401 from its target can make that one due (part three). */
export type SentToken =
  | {
      readonly kind: 'version';
      readonly name: string;
      readonly version: number;
      readonly stored: Buffer;
    }
  | { readonly kind: 'grant'; readonly name: string; readonly stored: Buffer };

/** Calls a version's token endpoint; the clients' fetchClientCredentialsToken in production. */
export type FetchToken = (
  config: Readonly<Record<string, string>>,
  clientSecret: string,
  signal: AbortSignal,
) => Promise<IssuedToken>;

export interface OAuth2Tokens {
  /**
   * A bearer token for one pinned version: the cached one until its refresh time, or a new one
   * fetched by whichever worker holds the refresh lease (D-1343).
   */
  token(
    workspaceId: string,
    name: string,
    version: number,
    connection: OpenedConnection,
    dataKey: Buffer,
    signal: AbortSignal,
  ): Promise<TokenOutcome>;
  /**
   * A bearer token from the connection's consent (REQ-466 part two, D-1345): the grant's access
   * token until its refresh time, or a refreshed one from whichever worker holds the grant's lease.
   */
  grantToken(
    workspaceId: string,
    name: string,
    connection: OpenedConnection,
    dataKey: Buffer,
    signal: AbortSignal,
  ): Promise<TokenOutcome>;
  /**
   * The target answered 401 to this token: make it due, so the next read refreshes. A token
   * another worker has already replaced is left alone, so one 401 never costs two refreshes.
   */
  rejected(workspaceId: string, sent: SentToken): Promise<void>;
}

const failed = (
  message: string,
  cls: Failed['class'],
  code: 'connection_token_failed' | 'connection_consent_required' = 'connection_token_failed',
): TokenOutcome => ({
  ok: false,
  result: { kind: 'failed', class: cls, error: { code, message } },
});
const consentRequired = (message: string): TokenOutcome =>
  failed(message, 'permanent', 'connection_consent_required');

/**
 * The worker's OAuth2 client-credentials tokens (REQ-466). Each cache read, claim and store is its
 * own one-statement transaction, so none is open across the token call. Nothing here logs a
 * token, a client secret or a token answer.
 */
export function createOAuth2Tokens(deps: {
  readonly uow: UnitOfWork<{ readonly connectionTokens: ConnectionTokenRepository }>;
  readonly cipher: SecretCipher;
  readonly fetchToken: FetchToken;
  /** This worker's id, so an operator can see who holds a lease. */
  readonly owner: string;
  readonly log: Logger;
  /** How long to wait on another worker's refresh before giving up for this attempt. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Consent-based connections (part two); without it they fail as connection_unusable. */
  readonly grants?: {
    readonly uow: UnitOfWork<{ readonly connectionGrants: ConnectionGrantRepository }>;
    readonly refresh: RefreshToken;
  };
}): OAuth2Tokens {
  const waitMs = deps.waitMs ?? 5_000;
  const pollMs = deps.pollMs ?? 250;
  const sleep = deps.sleep ?? abortableSleep;
  // The lease_owner column holds 200 characters; the uuid suffix takes 37 of them.
  const ownerPrefix = deps.owner.slice(0, 160);
  const tx = <T>(fn: (r: ConnectionTokenRepository) => Promise<T>): Promise<T> =>
    deps.uow
      .transaction(async ({ connectionTokens }) => ({
        ok: true,
        value: await fn(connectionTokens),
      }))
      .then((r) => r.value);
  const newOwner = () => `${ownerPrefix}:${randomUUID()}`;
  // The lease runs out on its own, and the caller reports the token error, so this only logs.
  const lostRelease = (workspaceId: string, name: string) => (err: unknown) => {
    deps.log.warn(
      { err, connection: name, workspace_id: workspaceId },
      'oauth2 lease release failed; the lease will expire on its own',
    );
  };

  /** Waits out another worker's refresh, or stops: the step's signal, or the wait's end. */
  async function waitOrStop(name: string, deadline: number, signal: AbortSignal) {
    if (signal.aborted) {
      return failed(`connection ${name}: the step stopped before it got a token`, 'transient');
    }
    if (Date.now() >= deadline) {
      return failed(`connection ${name} is still getting a token on another worker`, 'transient');
    }
    await sleep(pollMs, signal);
    return null;
  }

  return {
    async token(workspaceId, name, version, connection, dataKey, signal) {
      const ref = connectionTokenRef(workspaceId, name, version);
      const deadline = Date.now() + waitMs;
      for (;;) {
        const cached = await tx((r) => r.read(workspaceId, name, version));
        if (cached?.fresh != null) {
          return {
            ok: true,
            token: deps.cipher.open(dataKey, ref, cached.fresh),
            stored: cached.fresh,
          };
        }
        if (cached?.leaseHeld !== true) {
          // A unique owner per claim, so a worker's own earlier claim never reads as this one.
          const owner = newOwner();
          if (await tx((r) => r.claim(workspaceId, name, version, owner))) {
            return refresh(owner);
          }
        }
        const stop = await waitOrStop(name, deadline, signal);
        if (stop !== null) return stop;
      }

      async function refresh(owner: string): Promise<TokenOutcome> {
        const secret = connection.secrets['client_secret'];
        if (secret === undefined) {
          await tx((r) => r.release(workspaceId, name, version, owner));
          return failed(`connection ${name} is missing its client_secret`, 'permanent');
        }
        let issued: IssuedToken;
        try {
          issued = await deps.fetchToken(connection.config, secret, signal);
        } catch (err) {
          // If the release fails too, the lease runs out in 30 s on its own; the token error is
          // the one the step should report.
          await tx((r) => r.release(workspaceId, name, version, owner)).catch(
            lostRelease(workspaceId, name),
          );
          if (err instanceof UpstreamError) {
            return failed(`connection ${name}: ${err.message}`, err.class);
          }
          throw err;
        }
        // A holder that lost its lease stores nothing, but the token it got is still valid.
        const sealed = deps.cipher.seal(dataKey, ref, issued.accessToken);
        const stored = await tx((r) =>
          r.store(workspaceId, name, version, owner, sealed, issued.expiresInSeconds),
        );
        return { ok: true, token: issued.accessToken, stored: stored ? sealed : null };
      }
    },

    async grantToken(workspaceId, name, connection, dataKey, signal) {
      const grants = deps.grants;
      if (grants === undefined) {
        return failed(`this worker can't use consent for connection ${name}`, 'permanent');
      }
      const gtx = <T>(fn: (r: ConnectionGrantRepository) => Promise<T>): Promise<T> =>
        grants.uow
          .transaction(async ({ connectionGrants }) => ({
            ok: true,
            value: await fn(connectionGrants),
          }))
          .then((r) => r.value);
      const refreshGrant = grants.refresh;
      const accessRef = connectionGrantRef(workspaceId, name, 'access');
      const refreshRef = connectionGrantRef(workspaceId, name, 'refresh');
      const deadline = Date.now() + waitMs;
      for (;;) {
        const grant = await gtx((r) => r.read(workspaceId, name));
        if (grant === null || grant.status === 'revoked') {
          return consentRequired(`connection ${name} has no consent; connect it again`);
        }
        // A token issued to another client or provider is not this version's to send.
        if (
          grant.clientId !== connection.config['client_id'] ||
          grant.tokenUrl !== connection.config['token_url']
        ) {
          return consentRequired(
            `connection ${name} was consented for another client id or token URL; connect it again`,
          );
        }
        if (grant.freshAccess !== null) {
          return {
            ok: true,
            token: deps.cipher.open(dataKey, accessRef, grant.freshAccess),
            stored: grant.freshAccess,
          };
        }
        if (!grant.leaseHeld) {
          const owner = newOwner();
          const claimed = await gtx((r) => r.claim(workspaceId, name, owner));
          // The claim's own copy: another worker may have rotated it since the read above.
          if (claimed !== null) {
            const out = await refresh(owner, claimed.refresh);
            if (out !== null) return out;
            // A new consent replaced the grant while we held its lease; read that one next.
          }
        }
        const stop = await waitOrStop(name, deadline, signal);
        if (stop !== null) return stop;
      }

      /** The token, why there is none, or null when a new consent replaced the grant meanwhile. */
      async function refresh(owner: string, sealed: Buffer | null): Promise<TokenOutcome | null> {
        // The lease is ours; give it back on any way out that stores nothing.
        const release = () =>
          gtx((r) => r.release(workspaceId, name, owner)).catch(lostRelease(workspaceId, name));
        if (sealed === null) {
          if (!(await gtx((r) => r.revoke(workspaceId, name, owner, 'expired')))) return null;
          return consentRequired(
            `connection ${name}'s access token ran out and the provider gave no refresh token; connect it again`,
          );
        }
        const secret = connection.secrets['client_secret'];
        if (secret === undefined) {
          await release();
          return failed(`connection ${name} is missing its client_secret`, 'permanent');
        }
        let outcome: RefreshOutcome;
        try {
          const refreshToken = deps.cipher.open(dataKey, refreshRef, sealed);
          outcome = await refreshGrant(connection.config, secret, refreshToken, signal);
        } catch (err) {
          await release();
          if (err instanceof UpstreamError) {
            return failed(`connection ${name}: ${err.message}`, err.class);
          }
          throw err;
        }
        if (outcome.kind === 'invalid_grant') {
          if (!(await gtx((r) => r.revoke(workspaceId, name, owner, 'invalid_grant')))) return null;
          return consentRequired(
            `connection ${name}'s provider refused its refresh token; connect it again`,
          );
        }
        const issued = outcome.token;
        // A new consent may have replaced the grant meanwhile; then this stores nothing, and the
        // token it got is still valid for this one step.
        const sealedAccess = deps.cipher.seal(dataKey, accessRef, issued.accessToken);
        const stored = await gtx((r) =>
          r.store(
            workspaceId,
            name,
            owner,
            sealedAccess,
            issued.expiresInSeconds,
            issued.refreshToken === undefined
              ? null
              : deps.cipher.seal(dataKey, refreshRef, issued.refreshToken),
          ),
        );
        return { ok: true, token: issued.accessToken, stored: stored ? sealedAccess : null };
      }
    },

    async rejected(workspaceId, sent) {
      if (sent.kind === 'version') {
        await tx((r) => r.expire(workspaceId, sent.name, sent.version, sent.stored));
        return;
      }
      const grants = deps.grants;
      if (grants === undefined) return;
      await grants.uow.transaction(async ({ connectionGrants }) => {
        await connectionGrants.expire(workspaceId, sent.name, sent.stored);
        return { ok: true };
      });
    },
  };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
