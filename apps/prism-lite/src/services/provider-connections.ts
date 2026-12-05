import type { Target } from '../domain/aliases.js';
import { hashKey } from '../domain/keys.js';
import {
  ProviderConnectionSelector,
  type ProviderAllowlist,
  type ProviderConnection,
  type ProviderConnectionInput,
  type SecretCipher,
} from '../provider-connection-dependencies.js';
import type {
  ConnectionRepository,
  StoredConnection,
} from '../repositories/connection-repository.js';
import type { UpstreamCall, UpstreamResult } from './ports.js';

interface ConnectionDeps {
  readonly repo: ConnectionRepository;
  readonly cipher: SecretCipher;
  readonly allowlist: ProviderAllowlist;
  readonly probe: (baseUrl: string, apiKey: string, models: readonly string[]) => Promise<boolean>;
  readonly complete: (
    baseUrl: string,
    apiKey: string,
    request: UpstreamCall,
  ) => Promise<UpstreamResult>;
  readonly newId: () => string;
}

function summary(row: ProviderConnection): ProviderConnection {
  const { id, provider, baseUrl, models, enabled, keyLastFour, keyFingerprint } = row;
  return { id, provider, baseUrl, models, enabled, keyLastFour, keyFingerprint };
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
}: ConnectionDeps) {
  const allowed = (row: Pick<ProviderConnection, 'provider' | 'baseUrl'>) =>
    allowlist.find((entry) => entry.provider === row.provider && entry.baseUrl === row.baseUrl);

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
    send: (apiKey: string) => Promise<T>,
  ): Promise<T> {
    const dataKey = await cipher.unwrap(row.workspaceId, row);
    let apiKey: string;
    try {
      apiKey = cipher.open(
        dataKey,
        credentialRef(row.workspaceId, row.id, row.secretRef),
        row.ciphertext,
      );
    } finally {
      dataKey.fill(0);
    }
    return send(apiKey);
  }

  return {
    async register(workspaceId: string, input: ProviderConnectionInput) {
      if (!allModelsAllowed(input)) return undefined;

      const { apiKey, ...metadata } = input;
      const id = newId();
      const secretRef = newId();
      const { dataKey, wrapped } = await cipher.newKey(workspaceId);
      let ciphertext: Buffer;
      try {
        ciphertext = cipher.seal(dataKey, credentialRef(workspaceId, id, secretRef), apiKey);
      } finally {
        dataKey.fill(0);
      }
      const row = {
        ...metadata,
        ...wrapped,
        workspaceId,
        id,
        secretRef,
        ciphertext,
        enabled: false,
        keyLastFour: apiKey.slice(-4),
        keyFingerprint: hashKey(apiKey),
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
      if (!allModelsAllowed(row)) return { ok: false };
      return { ok: await withCredential(row, (apiKey) => probe(row.baseUrl, apiKey, row.models)) };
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
      if (row?.enabled !== true || !row.models.includes(model)) return undefined;
      const prices = allowed(row)?.prices;
      const price =
        prices !== undefined && Object.hasOwn(prices, model) ? prices[model] : undefined;
      if (price === undefined) return undefined;

      const target: Target = {
        provider: row.id,
        model,
        price: {
          inputPerMillion: BigInt(price.inputPerMillion),
          outputPerMillion: BigInt(price.outputPerMillion),
        },
      };
      return {
        target,
        call: (request: UpstreamCall) =>
          withCredential(row, (apiKey) => complete(row.baseUrl, apiKey, request)),
      };
    },
  };
}

export type ProviderConnections = ReturnType<typeof createProviderConnections>;
