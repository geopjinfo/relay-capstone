import { randomUUID } from 'node:crypto';
import type { ConnectionTokenRepository, UnitOfWork } from '@relay/db';
import {
  connectionTokenRef,
  UpstreamError,
  type OpenedConnection,
  type SecretCipher,
  type StepResult,
} from '@relay/engine';

type Failed = Extract<StepResult, { kind: 'failed' }>;

/** What a token endpoint gave: the token and how long it lives. */
export interface IssuedToken {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
}

export type TokenOutcome =
  { readonly ok: true; readonly token: string } | { readonly ok: false; readonly result: Failed };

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
}

const failed = (message: string, cls: Failed['class']): TokenOutcome => ({
  ok: false,
  result: { kind: 'failed', class: cls, error: { code: 'connection_token_failed', message } },
});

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
  /** How long to wait on another worker's refresh before giving up for this attempt. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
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

  return {
    async token(workspaceId, name, version, connection, dataKey, signal) {
      const ref = connectionTokenRef(workspaceId, name, version);
      const deadline = Date.now() + waitMs;
      for (;;) {
        const cached = await tx((r) => r.read(workspaceId, name, version));
        if (cached?.fresh != null) {
          return { ok: true, token: deps.cipher.open(dataKey, ref, cached.fresh) };
        }
        if (cached?.leaseHeld !== true) {
          // A unique owner per claim, so a worker's own earlier claim never reads as this one.
          const owner = `${ownerPrefix}:${randomUUID()}`;
          if (await tx((r) => r.claim(workspaceId, name, version, owner))) {
            return refresh(owner);
          }
        }
        if (signal.aborted) {
          return failed(`connection ${name}: the step stopped before it got a token`, 'transient');
        }
        if (Date.now() >= deadline) {
          return failed(
            `connection ${name} is still getting a token on another worker`,
            'transient',
          );
        }
        await sleep(pollMs, signal);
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
          await tx((r) => r.release(workspaceId, name, version, owner)).catch(() => undefined);
          if (err instanceof UpstreamError) {
            return failed(`connection ${name}: ${err.message}`, err.class);
          }
          throw err;
        }
        // A holder that lost its lease stores nothing, but the token it got is still valid.
        await tx((r) =>
          r.store(
            workspaceId,
            name,
            version,
            owner,
            deps.cipher.seal(dataKey, ref, issued.accessToken),
            issued.expiresInSeconds,
          ),
        );
        return { ok: true, token: issued.accessToken };
      }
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
