import type { Target } from '../domain/aliases.js';
import { dataControlsOf } from '../domain/data-controls.js';
import { hashKey } from '../domain/keys.js';
import {
  ProviderConnectionSelector,
  type DataControls,
  type ProviderAllowlist,
  type ProviderConnection,
  type ProviderConnectionInput,
  type ProviderKeyInput,
  type ProviderKeyList,
  type ProviderModelList,
  type SecretCipher,
} from '../provider-connection-dependencies.js';
import type {
  ConnectionRepository,
  KeyChange,
  KeyError,
  SealedKey,
  StoredConnection,
} from '../repositories/connection-repository.js';
import type { ProviderApi, UpstreamCall, UpstreamResult } from '../domain/ports.js';

interface ConnectionDeps {
  readonly repo: ConnectionRepository;
  readonly cipher: SecretCipher;
  readonly allowlist: ProviderAllowlist;
  readonly probe: (
    baseUrl: string,
    apiKey: string,
    models: readonly string[],
    api: ProviderApi,
  ) => Promise<boolean>;
  readonly complete: (
    baseUrl: string,
    apiKey: string,
    request: UpstreamCall,
    api: ProviderApi,
  ) => Promise<UpstreamResult>;
  readonly newId: () => string;
  /** Where a lost key-error write is reported; it must never fail the call it describes. */
  readonly log: { warn(fields: Record<string, unknown>, msg: string): void };
  readonly now?: () => number;
}

// Below this the fallback key can't get an answer back before the attempt's deadline.
const MIN_FALLBACK_MS = 1_000;

function summaryOf(
  row: Omit<ProviderConnection, 'dataControls'>,
  dataControls: DataControls,
): ProviderConnection {
  const { id, provider, baseUrl, models, enabled, keyLastFour, keyFingerprint } = row;
  return { id, provider, baseUrl, models, enabled, keyLastFour, keyFingerprint, dataControls };
}

const credentialRef = (workspaceId: string, connectionId: string, id: string) => ({
  workspaceId,
  name: `provider:${connectionId}:${id}`,
  version: 1,
});

export function createProviderConnections({
  repo,
  cipher,
  allowlist,
  probe,
  complete,
  newId,
  log,
  now = Date.now,
}: ConnectionDeps) {
  const allowed = (row: Pick<ProviderConnection, 'provider' | 'baseUrl'>) =>
    allowlist.find((entry) => entry.provider === row.provider && entry.baseUrl === row.baseUrl);
  const apiOf = (row: Pick<ProviderConnection, 'provider' | 'baseUrl'>): ProviderApi =>
    allowed(row)?.api ?? 'openai';
  // Read from the boot-time allowlist on every call; an operator's edit applies after a restart.
  const controlsOf = (row: Pick<ProviderConnection, 'provider' | 'baseUrl'>) =>
    dataControlsOf(allowed(row));
  const summary = (row: Omit<ProviderConnection, 'dataControls'>) =>
    summaryOf(row, controlsOf(row));

  function allModelsAllowed(
    connection: Pick<ProviderConnection, 'provider' | 'baseUrl' | 'models'>,
  ): boolean {
    const entry = allowed(connection);
    return (
      entry !== undefined && connection.models.every((model) => Object.hasOwn(entry.prices, model))
    );
  }

  async function withCredential<T>(
    row: StoredConnection,
    key: SealedKey,
    send: (apiKey: string) => Promise<T>,
  ): Promise<T> {
    const dataKey = await cipher.unwrap(row.workspaceId, key);
    let apiKey: string;
    try {
      apiKey = cipher.open(
        dataKey,
        credentialRef(row.workspaceId, row.id, key.secretRef),
        key.ciphertext,
      );
    } finally {
      dataKey.fill(0);
    }
    return send(apiKey);
  }

  async function seal(workspaceId: string, connectionId: string, apiKey: string) {
    const secretRef = newId();
    const { dataKey, wrapped } = await cipher.newKey(workspaceId);
    let ciphertext: Buffer;
    try {
      ciphertext = cipher.seal(
        dataKey,
        credentialRef(workspaceId, connectionId, secretRef),
        apiKey,
      );
    } finally {
      dataKey.fill(0);
    }
    return {
      ...wrapped,
      secretRef,
      ciphertext,
      keyLastFour: apiKey.slice(-4),
      keyFingerprint: hashKey(apiKey),
    };
  }

  /** The provider refused the key itself; any other failure says nothing about the key. */
  const refusedKey = (result: UpstreamResult) =>
    result.kind === 'failed' && (result.status === 401 || result.status === 403);

  /** A diagnostic write: logged by its code only, since a database error can quote its row. */
  async function recordKeyError(workspaceId: string, keyId: string, error: KeyError | null) {
    try {
      await repo.recordKeyError(workspaceId, keyId, error);
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      log.warn({ code, key_id: keyId }, 'provider key error not recorded');
    }
  }

  /**
   * The current key, then once the previous key if the provider refused the current one during a
   * rotation (REQ-412), within what is left of the attempt's time so the hold still covers it.
   * Each refusal is recorded on the key that got it, after the calls.
   */
  async function callWithKeys(row: StoredConnection, original: UpstreamCall) {
    const routing = allowed(row)?.routing;
    // The operator's provider pin rides on every OpenRouter call, whatever the caller sent.
    const request =
      routing === undefined
        ? original
        : { ...original, body: { ...original.body, provider: routing } };
    const started = now();
    const first = await withCredential(row, row, (apiKey) =>
      complete(row.baseUrl, apiKey, request, apiOf(row)),
    );
    if (!refusedKey(first)) return first;
    const left = request.timeoutMs - (now() - started);
    const previous = row.previous;
    if (previous === null || left < MIN_FALLBACK_MS) {
      await recordKeyError(row.workspaceId, row.secretRef, 'auth_failed');
      return first;
    }
    const second = await withCredential(row, previous, (apiKey) =>
      complete(row.baseUrl, apiKey, { ...request, timeoutMs: left }, apiOf(row)),
    );
    await recordKeyError(row.workspaceId, row.secretRef, 'auth_failed');
    if (refusedKey(second))
      await recordKeyError(row.workspaceId, previous.secretRef, 'auth_failed');
    return second;
  }

  return {
    async register(workspaceId: string, input: ProviderConnectionInput) {
      if (!allModelsAllowed(input)) return undefined;

      const { apiKey, ...metadata } = input;
      const id = newId();
      const row = {
        ...metadata,
        ...(await seal(workspaceId, id, apiKey)),
        workspaceId,
        id,
        enabled: false,
      };
      return (await repo.insert(row)) ? summary(row) : null;
    },
    async list(workspaceId: string) {
      return (await repo.list(workspaceId)).map(summary);
    },
    async setEnabled(workspaceId: string, id: string, enabled: boolean) {
      const row = await repo.setEnabled(workspaceId, id, enabled);
      return row === undefined ? undefined : summary(row);
    },
    async test(workspaceId: string, id: string) {
      const row = await repo.find(workspaceId, id);
      if (row === undefined) return undefined;
      if (row.currentRevoked || !allModelsAllowed(row)) return { ok: false };
      const ok = await withCredential(row, row, (apiKey) =>
        probe(row.baseUrl, apiKey, row.models, apiOf(row)),
      );
      await recordKeyError(workspaceId, row.secretRef, ok ? null : 'probe_failed');
      return { ok };
    },
    async rotate(
      workspaceId: string,
      id: string,
      input: ProviderKeyInput,
    ): Promise<Exclude<KeyChange, 'ok'> | ProviderKeyList> {
      const key = await seal(workspaceId, id, input.apiKey);
      const change = await repo.rotate(workspaceId, id, key);
      if (change !== 'ok') return change;
      return { connectionId: id, keys: (await repo.keys(workspaceId, id)) ?? [] };
    },
    async revoke(
      workspaceId: string,
      id: string,
      keyId: string,
    ): Promise<ProviderKeyList | undefined> {
      if ((await repo.revoke(workspaceId, id, keyId)) === 'not_found') return undefined;
      return { connectionId: id, keys: (await repo.keys(workspaceId, id)) ?? [] };
    },
    /** The connection's models with what the allowlist says they can do and cost (REQ-414). */
    async models(workspaceId: string, id: string): Promise<ProviderModelList | undefined> {
      const row = await repo.find(workspaceId, id);
      if (row === undefined) return undefined;
      const prices = allowed(row)?.prices ?? {};
      const models = row.models.flatMap((model) => {
        if (!Object.hasOwn(prices, model)) return [];
        const p = prices[model];
        if (p === undefined) return [];
        return [
          {
            model,
            structuredOutput: p.structuredOutput ?? false,
            contextTokens: p.contextTokens ?? null,
            inputPerMillion: p.inputPerMillion,
            outputPerMillion: p.outputPerMillion,
          },
        ];
      });
      return { connectionId: id, models, dataControls: controlsOf(row) };
    },
    async keys(workspaceId: string, id: string): Promise<ProviderKeyList | undefined> {
      const keys = await repo.keys(workspaceId, id);
      return keys === undefined ? undefined : { connectionId: id, keys };
    },
    async resolve(workspaceId: string, selector: string) {
      const slash = selector.indexOf('/');
      if (slash === -1) return undefined;
      const parsed = ProviderConnectionSelector.safeParse([
        selector.slice(0, slash),
        selector.slice(slash + 1),
      ]);
      if (!parsed.success) return undefined;
      const [id, model] = parsed.data;
      const row = await repo.find(workspaceId, id);
      if (row?.enabled !== true || row.currentRevoked || !row.models.includes(model)) {
        return undefined;
      }
      const prices = allowed(row)?.prices;
      const price =
        prices !== undefined && Object.hasOwn(prices, model) ? prices[model] : undefined;
      if (price === undefined) return undefined;

      const target: Target = {
        provider: row.id,
        vendor: row.provider,
        model,
        price: {
          inputPerMillion: BigInt(price.inputPerMillion),
          outputPerMillion: BigInt(price.outputPerMillion),
        },
      };
      return {
        target,
        dataControls: controlsOf(row),
        structuredOutput: price.structuredOutput === true,
        call: (request: UpstreamCall) => callWithKeys(row, request),
      };
    },
  };
}

export type ProviderConnections = ReturnType<typeof createProviderConnections>;
