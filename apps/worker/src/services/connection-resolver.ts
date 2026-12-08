import type { ConnectionReader, RunState, SecretReader, UnitOfWork } from '@relay/db';
import { mcpToolNames } from '@relay/contract';
import {
  AGENT_TOOL_STEP,
  connectionSecretRef,
  literalOrigin,
  materializeConnections,
  nodeConnectionRefs,
  DatabaseFailureError,
  operationOrigin,
  type OperationSource,
  type PinnedOperation,
  parseCredentials,
  renderHeader,
  requestOrigin,
  SLACK_API_ORIGIN,
  SHEETS_API_ORIGIN,
  type OpenedConnection,
  SecretIntegrityError,
  SecretsUnavailableError,
  type PlannedStep,
  type RequestSigning,
  type SecretCipher,
  type StepErrorCode,
  type StepResult,
} from '@relay/engine';
import type { OAuth2Tokens, SentToken } from './oauth2-tokens.js';
import type { Materialized } from './secret-resolver.js';

/** Fills `{"$connection": ...}` header values just before a step runs (REQ-460 part two). */
export interface ConnectionResolver {
  /** `signal` ends a wait on, or a call to, an OAuth2 token endpoint (REQ-466). */
  materialize(run: RunState, planned: PlannedStep, signal?: AbortSignal): Promise<Materialized>;
  /** The target answered 401: make the tokens the step sent due (REQ-466 part three). */
  rejected(run: RunState, sent: readonly SentToken[]): Promise<void>;
  /**
   * Each named mcp connection's `read_only_tools` at the version the run pinned (REQ-470). A
   * name with no pin, no stored version or another type is left out, so its tools all wait.
   */
  mcpReadOnly(run: RunState, names: readonly string[]): Promise<Record<string, string[]>>;
}

type Failed = Extract<StepResult, { kind: 'failed' }>;

const failed = (
  code: StepErrorCode,
  message: string,
  cls: Failed['class'] = 'permanent',
): Extract<Materialized, { ok: false }> => ({
  ok: false,
  result: { kind: 'failed', class: cls, error: { code, message } },
});

/**
 * Reads each pinned version and the connection's current status in one short transaction, then
 * unwraps and opens with no transaction open. Only references written in the node's own header
 * values resolve, at the version the trigger pinned, and only for a request whose origin the
 * version allows. The values live only in the input handed to the executor: `resolved_input`
 * and the trace keep the references, and nothing here logs.
 *
 * - No pin, or a version no longer stored: `connection_unusable`, permanent; a re-run pins again.
 * - Disabled now: `connection_disabled`, permanent.
 * - The request's origin isn't allowed: `destination_blocked`, permanent, before anything opens.
 * - The type can't fill the header it sits in: `connection_unusable`, permanent.
 * - KEK or key service unreachable: `secret_unavailable`, transient; bytes that don't
 *   authenticate: `secret_unavailable`, permanent, as for secrets.
 */
export function createConnectionResolver(deps: {
  readonly uow: UnitOfWork<{
    readonly secretReads: SecretReader;
    readonly connectionReads: ConnectionReader;
  }>;
  readonly cipher: SecretCipher;
  /** Access tokens for oauth2_client_credentials connections (REQ-466). */
  readonly tokens?: OAuth2Tokens;
  /** Pinned imported operations, whose server is a call_operation's origin (REQ-494, D-1516). */
  readonly operations?: OperationSource;
}): ConnectionResolver {
  /**
   * An agent's MCP call (REQ-470): the pinned version must be an enabled mcp connection whose
   * allowlist holds the tool and whose origins allow its own url; then its url and credential go
   * into the call's input, which only the executor sees.
   */
  async function materializeMcp(
    run: RunState,
    planned: PlannedStep,
    target: unknown,
  ): Promise<Materialized> {
    const name =
      typeof target === 'object' && target !== null && 'connection' in target
        ? target.connection
        : undefined;
    const tool =
      typeof target === 'object' && target !== null && 'tool' in target ? target.tool : undefined;
    if (typeof name !== 'string' || typeof tool !== 'string')
      return failed('connection_unusable', 'an MCP tool call names no connection or tool');
    const version = run.connectionPins?.[name];
    if (version === undefined)
      return failed(
        'connection_unusable',
        `connection ${name} has no version pinned on this run; re-run it to pin one`,
      );
    const read = await deps.uow.transaction(async ({ secretReads, connectionReads }) => ({
      ok: true,
      key: await secretReads.key(run.workspaceId),
      row: await connectionReads.version(run.workspaceId, name, version),
    }));
    const row = read.row;
    if (row === null)
      return failed(
        'connection_unusable',
        `connection ${name} version ${String(version)} is no longer stored`,
      );
    if (row.status === 'disabled')
      return failed('connection_disabled', `connection ${name} is disabled`);
    if (row.type !== 'mcp')
      return failed(
        'connection_unusable',
        `connection ${name} is a ${row.type} connection, not mcp`,
      );
    if (!mcpToolNames(row.config['tools']).includes(tool))
      return failed(
        'connection_unusable',
        `connection ${name} version ${String(version)} doesn't allow the tool ${tool}`,
      );
    const url = row.config['url'];
    const origin = url === undefined ? null : requestOrigin(url);
    if (url === undefined || origin === null || !row.allowedOrigins.includes(origin))
      return failed(
        'destination_blocked',
        `connection ${name} version ${String(version)} doesn't allow its own server`,
      );
    if (read.key === null) return failed('connection_unusable', 'the workspace has no secrets key');
    let dataKey: Buffer;
    try {
      dataKey = await deps.cipher.unwrap(run.workspaceId, read.key);
    } catch (err) {
      return failure(err);
    }
    try {
      const secrets = parseCredentials(
        deps.cipher.open(
          dataKey,
          connectionSecretRef(run.workspaceId, name, row.sealedVersion),
          row.ciphertext,
        ),
      );
      if (secrets === null)
        return failed(
          'secret_unavailable',
          `connection ${name} holds credentials that don't parse`,
        );
      const authorization = secrets['token'];
      return {
        ok: true,
        input: {
          ...planned.input,
          mcp: {
            connection: name,
            tool,
            url,
            ...(authorization === undefined ? {} : { authorization }),
          },
        },
      };
    } catch (err) {
      return failure(err);
    } finally {
      dataKey.fill(0);
    }
  }

  return {
    async materialize(run, planned, signal = new AbortController().signal) {
      const mcpTarget = planned.input['mcp'];
      if (planned.nodeType === AGENT_TOOL_STEP && mcpTarget !== undefined)
        return materializeMcp(run, planned, mcpTarget);
      const sites = nodeConnectionRefs(planned.node);
      if (sites.length === 0) return { ok: true, input: planned.input };
      const target = await originOf(run, planned, deps.operations, signal);
      if (!target.ok) return target;
      const { origin, host } = target;
      const pins = run.connectionPins ?? {};
      const names = [...new Set(sites.map((s) => s.name))];
      const pinned: [string, number][] = [];
      for (const name of names) {
        const version = pins[name];
        if (version === undefined)
          return failed(
            'connection_unusable',
            `connection ${name} has no version pinned on this run; re-run it to pin one`,
          );
        pinned.push([name, version]);
      }
      const read = await deps.uow.transaction(async ({ secretReads, connectionReads }) => ({
        ok: true,
        key: await secretReads.key(run.workspaceId),
        rows: await Promise.all(
          pinned.map(async ([name, version]) => ({
            name,
            version,
            row: await connectionReads.version(run.workspaceId, name, version),
          })),
        ),
      }));
      if (read.key === null)
        return failed('connection_unusable', 'the workspace has no secrets key');
      for (const { name, version, row } of read.rows) {
        if (row === null)
          return failed(
            'connection_unusable',
            `connection ${name} version ${String(version)} is no longer stored`,
          );
        if (row.status === 'disabled')
          return failed('connection_disabled', `connection ${name} is disabled`);
        if (origin === null || !row.allowedOrigins.includes(origin))
          return failed(
            'destination_blocked',
            `connection ${name} version ${String(version)} doesn't allow ${host}`,
          );
      }
      let dataKey: Buffer;
      try {
        dataKey = await deps.cipher.unwrap(run.workspaceId, read.key);
      } catch (err) {
        return failure(err);
      }
      try {
        const opened = new Map<string, OpenedConnection>();
        const versions = new Map(read.rows.map(({ name, version }) => [name, version]));
        for (const { name, row } of read.rows) {
          if (row === null) continue;
          const secrets = parseCredentials(
            deps.cipher.open(
              dataKey,
              connectionSecretRef(run.workspaceId, name, row.sealedVersion),
              row.ciphertext,
            ),
          );
          if (secrets === null)
            return failed(
              'secret_unavailable',
              `connection ${name} holds credentials that don't parse`,
            );
          opened.set(name, { type: row.type, config: row.config, secrets });
        }
        const spelled = new Set(sites.map((site) => site.header.toLowerCase()));
        if (spelled.size < sites.length)
          return failed('connection_unusable', 'two connections fill the same header');
        const values = new Map<string, string>();
        const sent: SentToken[] = [];
        let signing: RequestSigning | undefined;
        for (const { header, name } of sites) {
          const c = opened.get(name);
          if (c === undefined) continue;
          if (c.type === 'oauth2_client_credentials' || c.type === 'oauth2_authorization_code') {
            // REQ-466: the access token goes where a bearer token does, and nowhere else.
            if (header.toLowerCase() !== 'authorization')
              return failed(
                'connection_unusable',
                `connection ${name} is a ${c.type} credential for the Authorization header, not ${header}`,
              );
            const version = versions.get(name);
            if (deps.tokens === undefined || version === undefined)
              return failed('connection_unusable', 'this worker can’t get OAuth2 tokens');
            const got =
              c.type === 'oauth2_client_credentials'
                ? await deps.tokens.token(run.workspaceId, name, version, c, dataKey, signal)
                : await deps.tokens.grantToken(run.workspaceId, name, c, dataKey, signal);
            if (!got.ok) return { ok: false, result: got.result };
            values.set(header, `Bearer ${got.token}`);
            if (got.stored !== null)
              sent.push(
                c.type === 'oauth2_client_credentials'
                  ? { kind: 'version', name, version, stored: got.stored }
                  : { kind: 'grant', name, stored: got.stored },
              );
            continue;
          }
          if (c.type === 'hmac') {
            const sign = signingFor(name, header, c);
            if (!sign.ok) return failed('connection_unusable', sign.message);
            if (signing !== undefined)
              return failed('connection_unusable', 'a step can sign with one hmac connection only');
            signing = sign.signing;
            continue;
          }
          const rendered = renderHeader(name, header, c);
          if (!rendered.ok) return failed('connection_unusable', rendered.message);
          values.set(header, rendered.value);
        }
        const input = withoutLookalikes(
          materializeConnections(planned.input, sites, values),
          // One group per node type (connectionRefGroup), so the first site names it.
          sites[0]?.group ?? 'headers',
          sites.map((s) => s.header),
        );
        return {
          ok: true,
          input,
          ...(signing === undefined ? {} : { signing }),
          ...(sent.length === 0 ? {} : { sent }),
        };
      } catch (err) {
        return failure(err);
      } finally {
        dataKey.fill(0);
      }
    },

    async mcpReadOnly(run, names) {
      const pins = run.connectionPins ?? {};
      const pinned = names.flatMap((name) => {
        const version = pins[name];
        return version === undefined ? [] : [[name, version] as const];
      });
      if (pinned.length === 0) return {};
      const rows = await deps.uow.transaction(async ({ connectionReads }) => {
        const found = [];
        for (const [name, version] of pinned)
          found.push({ name, row: await connectionReads.version(run.workspaceId, name, version) });
        return { ok: true, rows: found };
      });
      const out: Record<string, string[]> = {};
      for (const { name, row } of rows.rows)
        if (row?.type === 'mcp') out[name] = mcpToolNames(row.config['read_only_tools']);
      return out;
    },

    async rejected(run, sent) {
      const tokens = deps.tokens;
      if (tokens === undefined) return;
      for (const s of sent) await tokens.rejected(run.workspaceId, s);
    },
  };
}

function failure(err: unknown): Materialized {
  if (err instanceof SecretsUnavailableError)
    return failed(
      'secret_unavailable',
      "the workspace's secrets key can't be reached",
      'transient',
    );
  if (err instanceof SecretIntegrityError)
    return failed(
      'secret_unavailable',
      'a stored connection does not authenticate; restore it from a backup',
    );
  throw err;
}

function signingFor(
  name: string,
  header: string,
  c: OpenedConnection,
): { ok: true; signing: RequestSigning } | { ok: false; message: string } {
  const want = c.config['header'];
  const algorithm = c.config['algorithm'];
  const encoding = c.config['encoding'];
  const key = c.secrets['secret'];
  if (
    want === undefined ||
    key === undefined ||
    (algorithm !== 'sha256' && algorithm !== 'sha512') ||
    (encoding !== 'hex' && encoding !== 'base64')
  )
    return { ok: false, message: `connection ${name} is missing a field its type needs` };
  // The client sets Content-Type on a JSON body, which would drop the signature.
  if (want.toLowerCase() === 'content-type')
    return { ok: false, message: `connection ${name} can't sign into Content-Type` };
  if (header.toLowerCase() !== want.toLowerCase())
    return {
      ok: false,
      message: `connection ${name} is a hmac credential for the ${want} header, not ${header}`,
    };
  return { ok: true, signing: { header: want, algorithm, encoding, key } };
}

/**
 * The input with any other header of the same name, in another case, removed: the client sends
 * header names lower-cased, last one winning, so a lookalike could replace the credential.
 * Publish refuses such a definition; this holds for a snapshot it never saw.
 */
function withoutLookalikes(
  input: Readonly<Record<string, unknown>>,
  group: string,
  owned: readonly string[],
): Readonly<Record<string, unknown>> {
  const headers = input[group];
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) return input;
  const keep = new Set(owned);
  const lower = new Set(owned.map((h) => h.toLowerCase()));
  const next = Object.fromEntries(
    Object.entries(headers).filter(([k]) => keep.has(k) || !lower.has(k.toLowerCase())),
  );
  return { ...input, [group]: next };
}

type Origin =
  | { readonly ok: true; readonly origin: string | null; readonly host: string }
  | Extract<Materialized, { ok: false }>;

/**
 * Where the step will send. An http_request goes to its url, whose origin publish kept literal;
 * a call_operation goes to its pinned operation's server, read here as the executor reads it
 * (the version is append-only, so both reads see the same server). A database failure is thrown.
 */
async function originOf(
  run: RunState,
  planned: PlannedStep,
  operations: OperationSource | undefined,
  signal: AbortSignal,
): Promise<Origin> {
  // slack_message always goes to Slack's api (REQ-487); the executor builds the url itself.
  if (planned.node.type === 'slack_message')
    return { ok: true, origin: requestOrigin(SLACK_API_ORIGIN), host: 'slack.com' };
  if (planned.node.type === 'sheets_append_row')
    return { ok: true, origin: requestOrigin(SHEETS_API_ORIGIN), host: 'sheets.googleapis.com' };
  if (planned.node.type === 'call_operation') {
    const { integration, version, operation } = planned.input;
    if (operations === undefined)
      return failed('connection_unusable', 'this worker can’t read imported operations');
    if (
      typeof integration !== 'string' ||
      typeof operation !== 'string' ||
      typeof version !== 'number'
    )
      return failed('invalid_params', 'integration, version and operation name no operation');
    let op: PinnedOperation | null;
    try {
      op = await operations.get(
        { workspaceId: run.workspaceId, integration, version, operation },
        signal,
      );
    } catch (err) {
      // As the executor: a database failure hands the lease back, a stored row it refuses fails.
      if (err instanceof DatabaseFailureError) throw err;
      return failed(
        'operation_unavailable',
        `${integration} v${String(version)} ${operation} could not be read`,
      );
    }
    if (op === null)
      return failed(
        'operation_unavailable',
        `${integration} v${String(version)} ${operation} is not imported`,
      );
    const origin = operationOrigin(op);
    if (origin === null)
      return failed('invalid_url', 'the spec names no absolute http or https server');
    // Allowed origins carry an explicit port, as requestOrigin spells them.
    return {
      ok: true,
      origin: requestOrigin(origin),
      host: URL.parse(origin)?.host ?? 'this host',
    };
  }
  // Publish already refuses a templated origin; this holds even for a snapshot it never saw.
  const published = literalOrigin(planned.node.params?.['url']);
  const sending = planned.input['url'];
  if (published === null || typeof sending !== 'string' || URL.parse(sending)?.origin !== published)
    return failed(
      'invalid_url',
      'a step that uses a connection must go to the host its definition names',
    );
  return {
    ok: true,
    origin: requestOrigin(sending),
    host: URL.parse(sending)?.host ?? 'this host',
  };
}
