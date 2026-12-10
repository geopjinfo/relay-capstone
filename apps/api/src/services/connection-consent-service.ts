import type {
  AuditRepository,
  ConnectionGrantRepository,
  ConnectionRepository,
  SecretRepository,
  UnitOfWork,
} from '@relay/db';
import {
  connectionGrantRef,
  connectionSecretRef,
  parseCredentials,
  SecretIntegrityError,
  SecretsUnavailableError,
  UpstreamError,
  type SecretCipher,
} from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { codeChallenge, newConsentFlow, type ConsentFlow } from '../lib/oauth-consent-flow.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

export interface ConsentRepositories {
  readonly connections: ConnectionRepository;
  readonly secrets: SecretRepository;
  readonly grants: ConnectionGrantRepository;
  readonly audit: AuditRepository;
}

/** The tokens a code exchange gave, or what stopped it (`HTTP <status>` or the client's code). */
export type CodeExchange = (
  config: Readonly<Record<string, string>>,
  clientSecret: string,
  grant: { readonly code: string; readonly redirectUri: string; readonly codeVerifier: string },
) => Promise<
  | {
      readonly kind: 'tokens';
      readonly accessToken: string;
      readonly expiresInSeconds: number;
      readonly refreshToken: string | null;
    }
  | { readonly kind: 'failed'; readonly error: string }
>;

/** Why a callback didn't store a grant; the console shows each as its own message. */
export type ConsentFailure =
  | 'consent_state_mismatch'
  | 'consent_denied'
  | 'consent_version_changed'
  | 'consent_exchange_failed'
  | 'consent_unavailable';

export interface ConsentCallback {
  readonly code?: string | undefined;
  readonly state?: string | undefined;
  readonly error?: string | undefined;
}

export type ConsentOutcome =
  | { readonly ok: true; readonly name: string }
  | {
      readonly ok: false;
      readonly name: string | null;
      readonly reason: ConsentFailure;
      /** For the log only: which check failed, never a code, token or state. */
      readonly detail: string;
    };

export interface ConnectionConsentService {
  /** Where to send the person, and the flow the cookie carries back. */
  start(name: string): Promise<Result<{ authorizeUrl: string; flow: ConsentFlow }>>;
  finish(
    callback: ConsentCallback,
    flow: ConsentFlow | null,
    userId: string,
    source: AuditSource,
  ): Promise<ConsentOutcome>;
  /** Forgets the grant's tokens; a connection with no live grant changes nothing. */
  disconnect(name: string, source: AuditSource): Promise<Result<{ disconnected: boolean }>>;
}

const CONSENT_TYPE = 'oauth2_authorization_code';

/**
 * OAuth2 consent for `oauth2_authorization_code` connections (REQ-466 part two, D-1345). The code
 * exchange runs with no transaction open: the version is read in one, the provider called, and
 * the grant written in another that checks the version is still current. Nothing here returns or
 * logs a code, token, verifier or state.
 */
export function createConnectionConsentService(deps: {
  readonly uow: UnitOfWork<ConsentRepositories>;
  readonly cipher: SecretCipher;
  readonly workspaceId: WorkspaceRef;
  /** RELAY_PUBLIC_URL without a trailing slash; null refuses every consent. */
  readonly publicUrl: string | null;
  readonly exchange: CodeExchange;
}): ConnectionConsentService {
  const { cipher } = deps;
  // Read when used, so each request acts in its own workspace (REQ-711).
  const ws = (): string => workspaceOf(deps.workspaceId);
  const redirectUri = (base: string) => `${base}/connections/oauth/callback`;

  /** The current version of a consent connection that may be consented to, or why not. */
  async function consentable(connections: ConnectionRepository, name: string) {
    const current = await connections.current(name);
    if (current === null) return fail('not_found', `connection ${name} not found`);
    if (current.type !== CONSENT_TYPE)
      return fail(
        'connection_consent_refused',
        `connection ${name} is a ${current.type} connection, which takes no consent`,
      );
    if (current.status === 'disabled')
      return fail('connection_consent_refused', `connection ${name} is disabled`);
    return ok(current);
  }

  return {
    async start(name) {
      const base = deps.publicUrl;
      if (base === null)
        return fail(
          'consent_unavailable',
          'OAuth2 consent needs RELAY_PUBLIC_URL, the address people reach this api at',
        );
      const found = await deps.uow.transaction(async ({ connections }) =>
        consentable(connections, name),
      );
      if (!found.ok) return found;
      const { config, version } = found.value;
      const authorize = URL.parse(config['authorize_url'] ?? '');
      const clientId = config['client_id'];
      if (authorize === null || clientId === undefined)
        throw new Error(`connection ${name} version ${String(version)} has no authorize_url`);
      const flow = newConsentFlow(name, version);
      const params = authorize.searchParams;
      params.set('response_type', 'code');
      params.set('client_id', clientId);
      params.set('redirect_uri', redirectUri(base));
      params.set('state', flow.state);
      params.set('code_challenge', codeChallenge(flow.codeVerifier));
      params.set('code_challenge_method', 'S256');
      const scope = config['scope'];
      if (scope !== undefined) params.set('scope', scope);
      const audience = config['audience'];
      if (audience !== undefined) params.set('audience', audience);
      return ok({ authorizeUrl: authorize.href, flow });
    },

    async finish(callback, flow, userId, source) {
      const refused = (
        reason: ConsentFailure,
        detail: string,
        name: string | null = flow?.name ?? null,
      ): ConsentOutcome => ({ ok: false, name, reason, detail });
      // The state check comes first, so nothing below runs for a callback this browser didn't start.
      if (flow === null) return refused('consent_state_mismatch', 'no consent cookie', null);
      if (callback.state === undefined || callback.state !== flow.state)
        return refused('consent_state_mismatch', 'state differs from the cookie');
      if (callback.error !== undefined) return refused('consent_denied', 'provider answered error');
      if (callback.code === undefined || callback.code === '')
        return refused('consent_exchange_failed', 'no code');
      const base = deps.publicUrl;
      if (base === null) return refused('consent_unavailable', 'no public URL');

      // Read in one short transaction; nothing is opened or sent while it is open.
      const read = await deps.uow.transaction(async ({ connections, secrets }) => {
        const found = await consentable(connections, flow.name);
        return ok({ found, key: await secrets.readKey() });
      });
      if (!read.ok) return refused('consent_unavailable', read.error.message);
      const { found, key } = read.value;
      if (!found.ok) return refused('consent_version_changed', found.error.message);
      const current = found.value;
      if (current.version !== flow.version)
        return refused('consent_version_changed', 'the connection has a newer version');
      if (key === null) throw new Error(`workspace ${ws()} has a connection but no key`);

      let dataKey: Buffer | null = null;
      try {
        dataKey = await cipher.unwrap(ws(), key);
        const secrets = parseCredentials(
          cipher.open(
            dataKey,
            connectionSecretRef(ws(), flow.name, current.sealedVersion),
            current.ciphertext,
          ),
        );
        const clientSecret = secrets?.['client_secret'];
        if (clientSecret === undefined)
          return refused('consent_exchange_failed', 'credentials unreadable');
        const got = await deps.exchange(current.config, clientSecret, {
          code: callback.code,
          redirectUri: redirectUri(base),
          codeVerifier: flow.codeVerifier,
        });
        if (got.kind === 'failed') return refused('consent_exchange_failed', `token: ${got.error}`);
        const access = cipher.seal(
          dataKey,
          connectionGrantRef(ws(), flow.name, 'access'),
          got.accessToken,
        );
        const refresh =
          got.refreshToken === null
            ? null
            : cipher.seal(
                dataKey,
                connectionGrantRef(ws(), flow.name, 'refresh'),
                got.refreshToken,
              );
        const clientId = current.config['client_id'];
        const tokenUrl = current.config['token_url'];
        if (clientId === undefined || tokenUrl === undefined)
          throw new Error(`connection ${flow.name} has no client_id or token_url`);
        return await deps.uow
          .transaction(async ({ connections, grants, audit }) => {
            // The version is checked again under the row lock a PUT takes, so a PUT while the person
            // was at the provider wins, and one racing this write (a type change that drops the
            // grant) either runs first and is seen here, or waits and drops what this stores.
            const now = await connections.lock(flow.name);
            if (now === null || now.currentVersion !== flow.version || now.status === 'disabled')
              return {
                ok: true,
                value: refused('consent_version_changed', 'changed during the exchange'),
              };
            await grants.grant(ws(), {
              name: flow.name,
              clientId,
              tokenUrl,
              version: flow.version,
              grantedBy: userId,
              access,
              expiresInSeconds: got.expiresInSeconds,
              refresh,
            });
            // REQ-215: who consented, on which version, and whether a refresh token came; no token.
            await recordAudit(audit, source, {
              area: 'secrets',
              action: 'connection_consented',
              targetType: 'connection',
              targetId: flow.name,
              summary: { version: flow.version, refresh_token: refresh !== null },
            });
            const done: ConsentOutcome = { ok: true, name: flow.name };
            return { ok: true, value: done };
          })
          .then((r) => r.value);
      } catch (err) {
        if (err instanceof SecretsUnavailableError)
          return refused('consent_unavailable', 'secrets key service unavailable');
        if (err instanceof SecretIntegrityError)
          return refused('consent_exchange_failed', 'credentials unreadable');
        if (err instanceof UpstreamError) return refused('consent_exchange_failed', err.code);
        throw err;
      } finally {
        dataKey?.fill(0);
      }
    },

    disconnect: (name, source) =>
      deps.uow.transaction(async ({ connections, grants, audit }) => {
        const summary = await connections.get(name);
        if (summary === null) return fail('not_found', `connection ${name} not found`);
        if (summary.type !== CONSENT_TYPE)
          return fail(
            'connection_consent_refused',
            `connection ${name} is a ${summary.type} connection, which takes no consent`,
          );
        const disconnected = await grants.disconnect(ws(), name);
        if (disconnected) {
          await recordAudit(audit, source, {
            area: 'secrets',
            action: 'connection_disconnected',
            targetType: 'connection',
            targetId: name,
            summary: {},
          });
        }
        return ok({ disconnected });
      }),
  };
}
