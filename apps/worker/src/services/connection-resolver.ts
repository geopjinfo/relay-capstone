import type { ConnectionReader, RunState, SecretReader, UnitOfWork } from '@relay/db';
import {
  connectionSecretRef,
  literalOrigin,
  materializeConnections,
  nodeConnectionRefs,
  SecretIntegrityError,
  SecretsUnavailableError,
  type PlannedStep,
  type SecretCipher,
  type StepErrorCode,
  type StepResult,
} from '@relay/engine';
import type { Materialized } from './secret-resolver.js';

/** Fills `{"$connection": ...}` header values just before a step runs (REQ-460 part two). */
export interface ConnectionResolver {
  materialize(run: RunState, planned: PlannedStep): Promise<Materialized>;
}

type Failed = Extract<StepResult, { kind: 'failed' }>;

const failed = (
  code: StepErrorCode,
  message: string,
  cls: Failed['class'] = 'permanent',
): Materialized => ({
  ok: false,
  result: { kind: 'failed', class: cls, error: { code, message } },
});

/** `scheme://host:port` of a request URL, the form allowed origins are stored in (D-1270). */
export function requestOrigin(url: string): string | null {
  const u = URL.parse(url);
  if (u === null || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
  const port = u.port === '' ? (u.protocol === 'https:' ? '443' : '80') : u.port;
  return `${u.protocol}//${u.hostname}:${port}`;
}

/** What one pinned version opened to; held only for the call, never logged or stored. */
interface Opened {
  readonly type: string;
  readonly config: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
}

type Rendered =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

/**
 * The header value a connection gives `header`, or why it can't. Bearer and basic credentials
 * belong in Authorization and an API key in the header its connection names, so a definition
 * can't move a credential into a header a receiver might echo or log. An hmac connection signs
 * the body, which a header value can't do; the authenticated HTTP step (REQ-465) will.
 */
export function renderHeader(name: string, header: string, c: Opened): Rendered {
  const wrong = (want: string): Rendered => ({
    ok: false,
    message: `connection ${name} is a ${c.type} credential for the ${want} header, not ${header}`,
  });
  const missing: Rendered = {
    ok: false,
    message: `connection ${name} is missing a field its type needs`,
  };
  const h = header.toLowerCase();
  switch (c.type) {
    case 'bearer': {
      const token = c.secrets['token'];
      if (h !== 'authorization') return wrong('Authorization');
      return token === undefined ? missing : { ok: true, value: `Bearer ${token}` };
    }
    case 'basic': {
      const user = c.config['username'];
      const password = c.secrets['password'];
      if (h !== 'authorization') return wrong('Authorization');
      if (user === undefined || password === undefined) return missing;
      return {
        ok: true,
        value: `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`,
      };
    }
    case 'api_key': {
      const want = c.config['header'];
      const key = c.secrets['key'];
      if (want === undefined || key === undefined) return missing;
      return h === want.toLowerCase() ? { ok: true, value: key } : wrong(want);
    }
    default:
      return {
        ok: false,
        message: `connection ${name} is a ${c.type} connection, which signs the request and can't be a header value`,
      };
  }
}

function credentials(json: string): Readonly<Record<string, string>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') return null;
    out[k] = v;
  }
  return out;
}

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
}): ConnectionResolver {
  return {
    async materialize(run, planned) {
      const sites = nodeConnectionRefs(planned.node);
      if (sites.length === 0) return { ok: true, input: planned.input };
      // Publish already refuses a templated origin; this holds even for a snapshot it never saw.
      const published = literalOrigin(planned.node.params?.['url']);
      const sending = planned.input['url'];
      if (
        published === null ||
        typeof sending !== 'string' ||
        URL.parse(sending)?.origin !== published
      )
        return failed(
          'invalid_url',
          'a step that uses a connection must go to the host its definition names',
        );
      const origin = requestOrigin(sending);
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
      for (const { name, version, row } of read.rows) {
        if (row === null || read.key === null)
          return failed(
            'connection_unusable',
            `connection ${name} version ${String(version)} is no longer stored`,
          );
        if (row.status === 'disabled')
          return failed('connection_disabled', `connection ${name} is disabled`);
        if (origin === null || !row.allowedOrigins.includes(origin))
          return failed(
            'destination_blocked',
            `connection ${name} version ${String(version)} doesn't allow ${URL.parse(sending)?.host ?? 'this host'}`,
          );
      }
      if (read.key === null)
        return failed('connection_unusable', 'the workspace has no secrets key');
      let dataKey: Buffer;
      try {
        dataKey = await deps.cipher.unwrap(run.workspaceId, read.key);
      } catch (err) {
        return failure(err);
      }
      try {
        const opened = new Map<string, Opened>();
        for (const { name, row } of read.rows) {
          if (row === null) continue;
          const secrets = credentials(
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
        const values = new Map<string, string>();
        for (const { header, name } of sites) {
          const c = opened.get(name);
          if (c === undefined) continue;
          const rendered = renderHeader(name, header, c);
          if (!rendered.ok) return failed('connection_unusable', rendered.message);
          values.set(header, rendered.value);
        }
        return { ok: true, input: materializeConnections(planned.input, sites, values) };
      } catch (err) {
        return failure(err);
      } finally {
        dataKey.fill(0);
      }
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
