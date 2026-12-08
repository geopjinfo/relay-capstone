import type { RunState, SecretReader, UnitOfWork } from '@relay/db';
import type { SentToken } from './oauth2-tokens.js';
import {
  FIXED_DESTINATION_TYPES,
  literalOrigin,
  materializeSecrets,
  nodeSecretRefs,
  SecretIntegrityError,
  SecretsUnavailableError,
  type PlannedStep,
  type RequestSigning,
  type SecretCipher,
  type StepResult,
} from '@relay/engine';

type Failed = Extract<StepResult, { kind: 'failed' }>;

export type Materialized =
  | {
      readonly ok: true;
      readonly input: Readonly<Record<string, unknown>>;
      /** An hmac connection's key for this call only (REQ-465); the executor signs with it. */
      readonly signing?: RequestSigning;
      /** The OAuth2 tokens this input carries, for the refresh after a 401 (REQ-466). */
      readonly sent?: readonly SentToken[];
    }
  | { readonly ok: false; readonly result: Failed };

/** Puts secret values into a step's input just before it runs (REQ-223 part two, D-311). */
export interface SecretResolver {
  materialize(run: RunState, planned: PlannedStep): Promise<Materialized>;
}

const revoked = (message: string): Materialized => ({
  ok: false,
  result: { kind: 'failed', class: 'permanent', error: { code: 'secret_revoked', message } },
});

/**
 * Reads each pinned version in one short transaction, then unwraps and opens with no
 * transaction open. Only the references written in the node's own params resolve (see
 * `nodeSecretRefs`), at the version the trigger pinned. The values live only in the input handed
 * to the executor: the stored `resolved_input` keeps the references, and nothing here logs.
 *
 * - No pin, no row, or a revoked version: `secret_revoked`, permanent. A re-run pins the
 *   current version again.
 * - KEK or key service unreachable: `secret_unavailable`, transient, so the step retries with
 *   backoff and never ends as `snapshot_mismatch`.
 * - Bytes that don't authenticate: `secret_unavailable`, permanent; retrying can't fix them.
 */
export function createSecretResolver(deps: {
  readonly uow: UnitOfWork<{ readonly secretReads: SecretReader }>;
  readonly cipher: SecretCipher;
}): SecretResolver {
  return {
    async materialize(run, planned) {
      const sites = nodeSecretRefs(planned.node);
      if (sites.length === 0) return { ok: true, input: planned.input };
      // Publish already refuses a templated origin; this holds even for a snapshot it never saw.
      // A type whose destination is the worker's own config (send_email) has no url to check.
      const published = literalOrigin(planned.node.params?.['url']);
      const sending = planned.input['url'];
      if (
        !FIXED_DESTINATION_TYPES.has(planned.node.type) &&
        (published === null ||
          typeof sending !== 'string' ||
          URL.parse(sending)?.origin !== published)
      ) {
        return {
          ok: false,
          result: {
            kind: 'failed',
            class: 'permanent',
            error: {
              code: 'invalid_url',
              message: 'a step that sends a secret must go to the host its definition names',
            },
          },
        };
      }
      const names = [...new Set(sites.map((s) => s.name))];
      // A tenant's run (REQ-384) sends its bound secret for a name; the pin is that secret's.
      const aliases = run.secretBinding?.aliases ?? {};
      const pinned: { name: string; stored: string; version: number }[] = [];
      for (const name of names) {
        const version = run.secretPins[name];
        if (version === undefined)
          return revoked(`secret ${name} has no version pinned on this run; re-run it to pin one`);
        pinned.push({
          name,
          stored: Object.hasOwn(aliases, name) ? (aliases[name] ?? name) : name,
          version,
        });
      }
      const read = await deps.uow.transaction(async ({ secretReads }) => ({
        ok: true,
        key: await secretReads.key(run.workspaceId),
        rows: await Promise.all(
          pinned.map(async ({ name, stored, version }) => ({
            name,
            stored,
            version,
            row: await secretReads.version(run.workspaceId, stored, version),
          })),
        ),
      }));
      for (const { stored, version, row } of read.rows) {
        if (row === null || read.key === null)
          return revoked(`secret ${stored} version ${String(version)} is no longer stored`);
        if (row.status === 'revoked')
          return revoked(`secret ${stored} version ${String(version)} was revoked`);
      }
      if (read.key === null) return revoked('the workspace has no secrets key');
      let dataKey: Buffer;
      try {
        dataKey = await deps.cipher.unwrap(run.workspaceId, read.key);
      } catch (err) {
        return failure(err);
      }
      try {
        const values = new Map<string, string>();
        for (const { name, stored, version, row } of read.rows) {
          if (row === null) continue;
          values.set(
            name,
            deps.cipher.open(
              dataKey,
              { workspaceId: run.workspaceId, name: stored, version },
              row.ciphertext,
            ),
          );
        }
        return { ok: true, input: materializeSecrets(planned.input, sites, values) };
      } catch (err) {
        return failure(err);
      } finally {
        dataKey.fill(0);
      }
    },
  };
}

function failure(err: unknown): Materialized {
  if (err instanceof SecretsUnavailableError) {
    return {
      ok: false,
      result: {
        kind: 'failed',
        class: 'transient',
        error: {
          code: 'secret_unavailable',
          message: "the workspace's secrets key can't be reached",
        },
      },
    };
  }
  if (err instanceof SecretIntegrityError) {
    return {
      ok: false,
      result: {
        kind: 'failed',
        class: 'permanent',
        error: {
          code: 'secret_unavailable',
          message: 'a stored secret does not authenticate; restore it from a backup',
        },
      },
    };
  }
  throw err;
}
