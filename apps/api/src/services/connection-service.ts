import { mcpToolNames, type PutConnectionRequest } from '@relay/contract';
import type {
  AuditRepository,
  ConnectionGrantRepository,
  ConnectionRepository,
  ConnectionSummary,
  ConnectionVersion,
  ConsentView,
  SecretRepository,
  UnitOfWork,
} from '@relay/db';
import {
  connectionSecretRef,
  parseCredentials,
  renderHeader,
  requestOrigin,
  SecretIntegrityError,
  SecretsUnavailableError,
  type SecretCipher,
} from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceDataKey } from '../lib/workspace-key.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

export type ConnectionSummaryView = ConnectionSummary;
export type ConnectionVersionView = ConnectionVersion;
export type ConnectionConsentView = ConsentView;

export interface ConnectionRepositories {
  readonly connections: ConnectionRepository;
  /** For the workspace data key only: connections are sealed under the secrets store's key. */
  readonly secrets: SecretRepository;
  readonly audit: AuditRepository;
  /** Consent grants, read for the detail view (REQ-466 part two). */
  readonly grants: ConnectionGrantRepository;
}

export interface ConnectionDeclarationView {
  readonly name: string;
  readonly idempotency: ConnectionSummary['idempotency'];
  readonly type: ConnectionSummary['type'];
}

export interface ConnectionDetail {
  readonly summary: ConnectionSummaryView;
  readonly versions: readonly ConnectionVersionView[];
  /** Only on oauth2_authorization_code connections (REQ-466 part two). */
  readonly consent?: ConsentView;
}

export interface ConnectionService {
  /** Stores the next version; credentials are sealed, or kept from the current version. */
  put(
    name: string,
    body: PutConnectionRequest,
    source: AuditSource,
  ): Promise<Result<ConnectionDetail>>;
  list(): Promise<Result<readonly ConnectionSummaryView[]>>;
  /** Each connection's name and declared idempotency support, for the builder (REQ-480). */
  declarations(): Promise<Result<readonly ConnectionDeclarationView[]>>;
  get(name: string): Promise<Result<ConnectionDetail>>;
  /** One live GET with the current version's credential; records ok or failing (part three). */
  check(name: string, url: string, source: AuditSource): Promise<Result<ConnectionCheckView>>;
  /** Published workflows whose serving version names the connection. */
  usage(name: string): Promise<Result<ConnectionUsageView>>;
  /** Disabling a disabled connection (or enabling an enabled one) changes and records nothing. */
  setEnabled(
    name: string,
    enabled: boolean,
    source: AuditSource,
  ): Promise<Result<ConnectionDetail>>;
}

/**
 * Connection management for the api's workspace (REQ-460, D-1270). Credentials are write-only:
 * nothing here returns or logs one. A write locks the workspace key row, then the connection
 * row, in one transaction, the same order the secrets store uses.
 */
export interface ConnectionCheckView {
  readonly name: string;
  readonly version: number;
  readonly status: 'ok' | 'failing';
  readonly httpStatus: number | null;
  readonly error: string | null;
  readonly checkedAt: Date;
  readonly recorded: boolean;
}

export interface ConnectionUsageView {
  readonly name: string;
  readonly workflows: readonly { id: string; name: string; version: number | null }[];
  readonly truncated: boolean;
}

/**
 * The port a check sends through: one GET, the status back, or the transport's error code. The
 * composition root builds it on the SSRF guard with no redirects and a short budget, and reads
 * the body only to drop it.
 */
export type ConnectionProbe = (req: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}) => Promise<
  | { readonly kind: 'response'; readonly status: number }
  | { readonly kind: 'failed'; readonly code: string }
>;

/**
 * Gets a fresh client-credentials token for a check (REQ-466), never from the workers' cache:
 * the token, or what stopped it (`HTTP <status>` or the transport's code).
 */
export type ConnectionTokenProbe = (
  config: Readonly<Record<string, string>>,
  clientSecret: string,
) => Promise<
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'failed'; readonly error: string }
>;

/**
 * Lists an MCP server's tools for a check (REQ-470): their names, or what stopped the listing
 * (`HTTP <status>` or the transport's code). Built on the same guard and budget as the GET probe.
 */
export type McpToolsProbe = (server: {
  readonly url: string;
  readonly authorization: string | undefined;
}) => Promise<
  | { readonly kind: 'tools'; readonly names: readonly string[] }
  | { readonly kind: 'failed'; readonly error: string; readonly status?: number }
>;

/** The most workflows a usage answer lists. */
export const CONNECTION_USAGE_MAX = 200;

export function createConnectionService(deps: {
  readonly uow: UnitOfWork<ConnectionRepositories>;
  readonly cipher: SecretCipher;
  readonly workspaceId: WorkspaceRef;
  readonly probe?: ConnectionProbe;
  readonly tokenProbe?: ConnectionTokenProbe;
  /** RELAY_MCP_CLIENT: whether `mcp` connections may be stored (REQ-470). */
  readonly mcp?: boolean;
  readonly mcpProbe?: McpToolsProbe;
}): ConnectionService {
  const { cipher } = deps;
  // Read when used, so each request acts in its own workspace (REQ-711).
  const ws = (): string => workspaceOf(deps.workspaceId);
  const notFound = (name: string) => fail('not_found', `connection ${name} not found`);

  /** A put without secrets needs an earlier version of the same type to keep them from. */
  function secretsRequired(
    name: string,
    body: PutConnectionRequest,
    current: ConnectionSummaryView | null,
  ): Result<never> | null {
    if (body.secrets !== undefined || (current !== null && current.type === body.type)) return null;
    return fail(
      'connection_secrets_required',
      current === null
        ? `connection ${name} is new, so its secrets are required`
        : `connection ${name} changes type from ${current.type} to ${body.type}, so its secrets are required`,
    );
  }

  async function detail(
    connections: ConnectionRepository,
    name: string,
    grants: ConnectionGrantRepository,
  ): Promise<ConnectionDetail | null> {
    const summary = await connections.get(name);
    if (summary === null) return null;
    const versions = await connections.versions(name);
    return summary.type === 'oauth2_authorization_code'
      ? { summary, versions, consent: await grants.consent(ws(), name) }
      : { summary, versions };
  }

  return {
    async put(name, body, source) {
      if (body.type === 'mcp') {
        const url = 'url' in body.config ? body.config.url : '';
        const refused = mcpRefusal(url, body.allowed_origins, deps.mcp === true);
        if (refused !== null) return fail('invalid_request', refused);
      }
      try {
        return await deps.uow.transaction(async ({ connections, secrets, audit, grants }) => {
          // Checked before the key so a request that can't succeed never waits on the key
          // service; checked again under the lock, as a concurrent write may change the type.
          const missing = secretsRequired(name, body, await connections.get(name));
          if (missing !== null) return missing;
          const { key, keyChange } = await workspaceDataKey(secrets, cipher, ws());
          let added: ConnectionVersionView;
          let consentRevoked = false;
          try {
            const current = await connections.lock(name);
            const version = current === null ? 1 : current.currentVersion + 1;
            const stillMissing = secretsRequired(name, body, current);
            if (stillMissing !== null) return stillMissing;
            let kept: number | null = null;
            if (body.secrets === undefined && current !== null) {
              const versions = await connections.versions(name);
              kept =
                versions.find((v) => v.version === current.currentVersion)?.secretsFrom ?? null;
              if (kept === null)
                throw new Error(
                  `connection ${name} has no version ${String(current.currentVersion)}`,
                );
            }
            added = await connections.addVersion({
              name,
              version,
              type: body.type,
              // Optional settings an admin left out are not stored (REQ-466's scope and audience).
              config: Object.fromEntries(
                Object.entries(body.config).filter(
                  (e): e is [string, string] => typeof e[1] === 'string',
                ),
              ),
              allowedOrigins: body.allowed_origins,
              // REQ-480: an omitted declaration keeps what an admin said before.
              idempotency: body.idempotency ?? current?.idempotency ?? 'unknown',
              secrets:
                kept === null
                  ? {
                      kind: 'own',
                      ciphertext: cipher.seal(
                        key,
                        connectionSecretRef(ws(), name, version),
                        JSON.stringify(body.secrets),
                      ),
                    }
                  : { kind: 'borrow', from: kept },
            });
            // REQ-466: a type change away from consent drops the tokens, so none outlives the
            // only route (disconnect) that could drop them.
            if (current?.type === 'oauth2_authorization_code' && body.type !== current.type)
              consentRevoked = await grants.disconnect(ws(), name);
          } finally {
            key.fill(0);
          }
          // REQ-215: what changed and where it may go; a credential never.
          await recordAudit(audit, source, {
            area: 'secrets',
            action: 'connection_version_added',
            targetType: 'connection',
            targetId: name,
            summary: {
              version: added.version,
              type: added.type,
              allowed_origins: added.allowedOrigins,
              idempotency: added.idempotency,
              secrets_changed: added.secretsFrom === added.version,
              ...(consentRevoked ? { consent_revoked: true } : {}),
              ...(keyChange === null ? {} : { workspace_key: keyChange }),
            },
          });
          const after = await detail(connections, name, grants);
          if (after === null) throw new Error(`connection ${name} vanished after its write`);
          return ok(after);
        });
      } catch (err) {
        if (err instanceof SecretsUnavailableError)
          return fail(
            'secrets_unavailable',
            'the secrets key service is unavailable; try again later',
          );
        throw err;
      }
    },

    list: () => deps.uow.transaction(async ({ connections }) => ok(await connections.list())),

    declarations: () =>
      deps.uow.transaction(async ({ connections }) =>
        ok(
          (await connections.list()).map((c) => ({
            name: c.name,
            idempotency: c.idempotency,
            type: c.type,
          })),
        ),
      ),

    get: (name) =>
      deps.uow.transaction(async ({ connections, grants }) => {
        const found = await detail(connections, name, grants);
        return found === null ? notFound(name) : ok(found);
      }),

    async check(name, url, source) {
      const probe = deps.probe;
      if (probe === undefined) throw new Error('connection checks are not wired');
      const refused = (message: string) => fail('connection_check_refused', message);
      // Read in one short transaction; nothing opens or sends while it is open.
      const read = await deps.uow.transaction(async ({ connections, secrets }) => ({
        ok: true as const,
        current: await connections.current(name),
        key: await secrets.readKey(),
      }));
      const current = read.current;
      if (current === null) return notFound(name);
      if (current.status === 'disabled') return refused(`connection ${name} is disabled`);
      const origin = requestOrigin(url);
      if (origin === null || !current.allowedOrigins.includes(origin))
        return refused(
          `connection ${name} version ${String(current.version)} doesn't allow ${URL.parse(url)?.host ?? 'that host'}`,
        );
      const isMcp = current.type === 'mcp';
      // An MCP server answers JSON-RPC at its own endpoint, so that is the only url it's checked at.
      if (isMcp && url !== current.config['url'])
        return refused(
          `connection ${name} is an mcp connection, checked only at its server url ${current.config['url'] ?? ''}`,
        );
      const header = current.type === 'api_key' ? current.config['header'] : 'Authorization';
      // A consent connection's token belongs to the workers' grant; part three checks it.
      if (
        header === undefined ||
        current.type === 'hmac' ||
        current.type === 'oauth2_authorization_code'
      )
        return refused(
          `connection ${name} is a ${current.type} connection, which a check can't send`,
        );
      if (read.key === null) throw new Error(`workspace ${ws()} has a connection but no key`);
      // Bytes that don't open are recorded as a failing check, the way the admin can see it.
      let value: string | null = null;
      let httpStatus: number | null = null;
      let error: string | null = null;
      let dataKey: Buffer | null = null;
      let clientSecret: string | null = null;
      let mcpAuthorization: string | undefined;
      try {
        dataKey = await cipher.unwrap(ws(), read.key);
        const secrets = parseCredentials(
          cipher.open(
            dataKey,
            connectionSecretRef(ws(), name, current.sealedVersion),
            current.ciphertext,
          ),
        );
        if (secrets === null) {
          error = 'credentials_unreadable';
        } else {
          if (isMcp) {
            mcpAuthorization = secrets['token'];
          } else if (current.type !== 'oauth2_client_credentials') {
            const rendered = renderHeader(name, header, {
              type: current.type,
              config: current.config,
              secrets,
            });
            if (!rendered.ok) return refused(rendered.message);
            value = rendered.value;
          } else {
            clientSecret = secrets['client_secret'] ?? null;
            if (clientSecret === null) error = 'credentials_unreadable';
          }
        }
      } catch (err) {
        if (err instanceof SecretsUnavailableError)
          return fail(
            'secrets_unavailable',
            'the secrets key service is unavailable; try again later',
          );
        if (!(err instanceof SecretIntegrityError)) throw err;
        error = 'credentials_unreadable';
      } finally {
        dataKey?.fill(0);
      }
      // REQ-466: a fresh token first, through the same guard; a failure is the check's result.
      if (clientSecret !== null) {
        if (deps.tokenProbe === undefined) throw new Error('connection token checks are not wired');
        const got = await deps.tokenProbe(current.config, clientSecret);
        if (got.kind === 'token') value = `Bearer ${got.token}`;
        else error = `token: ${got.error}`;
      }
      // REQ-470: a tools/list, and every allowlisted tool must be on it; names only are kept.
      if (isMcp && error === null) {
        if (deps.mcpProbe === undefined) throw new Error('mcp connection checks are not wired');
        const listed = await deps.mcpProbe({
          url: current.config['url'] ?? url,
          authorization: mcpAuthorization,
        });
        if (listed.kind === 'failed') {
          httpStatus = listed.status ?? null;
          error = listed.error;
        } else {
          const missing = mcpToolNames(current.config['tools']).filter(
            (n) => !listed.names.includes(n),
          );
          error = missing.length === 0 ? null : `tools not listed: ${missing.join(', ')}`;
        }
      }
      // The call: guarded, bounded, no redirects; only its status is kept.
      if (value !== null) {
        const res = await probe({ url, headers: { [header]: value } });
        if (res.kind === 'response') {
          httpStatus = res.status;
          error = res.status >= 200 && res.status < 300 ? null : `HTTP ${String(res.status)}`;
        } else {
          error = res.code;
        }
      }
      return deps.uow.transaction(async ({ connections, audit }) => {
        const at = await connections.recordCheck(name, current.version, error);
        // REQ-215: the outcome and where it went; never the credential or the response body.
        await recordAudit(audit, source, {
          area: 'secrets',
          action: 'connection_checked',
          targetType: 'connection',
          targetId: name,
          summary: {
            version: current.version,
            origin,
            status: error === null ? 'ok' : 'failing',
            http_status: httpStatus,
            error,
            recorded: at !== null,
          },
        });
        return ok({
          name,
          version: current.version,
          status: error === null ? ('ok' as const) : ('failing' as const),
          httpStatus,
          error,
          checkedAt: at ?? new Date(),
          recorded: at !== null,
        });
      });
    },

    usage: (name) =>
      deps.uow.transaction(async ({ connections }) => {
        if ((await connections.get(name)) === null) return notFound(name);
        const rows = await connections.usedBy(name, CONNECTION_USAGE_MAX + 1);
        return ok({
          name,
          workflows: rows.slice(0, CONNECTION_USAGE_MAX),
          truncated: rows.length > CONNECTION_USAGE_MAX,
        });
      }),

    setEnabled: (name, enabled, source) =>
      deps.uow.transaction(async ({ connections, audit, grants }) => {
        const current = await connections.lock(name);
        if (current === null) return notFound(name);
        const disabled = current.status === 'disabled';
        if (disabled === !enabled) {
          const same = await detail(connections, name, grants);
          if (same === null) throw new Error(`connection ${name} vanished under its lock`);
          return ok(same);
        }
        // Enabling asks for a fresh check: the last result predates the pause.
        const status = enabled ? 'unchecked' : 'disabled';
        await connections.setStatus(name, status);
        await recordAudit(audit, source, {
          area: 'secrets',
          action: enabled ? 'connection_enabled' : 'connection_disabled',
          targetType: 'connection',
          targetId: name,
          summary: { before: { status: current.status }, after: { status } },
        });
        const after = await detail(connections, name, grants);
        if (after === null) throw new Error(`connection ${name} vanished after its write`);
        return ok(after);
      }),
  };
}

/** Why an `mcp` connection can't be stored, or null (REQ-470). */
function mcpRefusal(url: string, allowed: readonly string[], enabled: boolean): string | null {
  if (!enabled) return 'mcp connections need RELAY_MCP_CLIENT on';
  // The server's own origin must be allowed, or every call would be refused at send time.
  const origin = requestOrigin(url);
  return origin !== null && allowed.includes(origin)
    ? null
    : `allowed_origins must include ${origin ?? 'the url'}'s origin`;
}
