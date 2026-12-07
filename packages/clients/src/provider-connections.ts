import { z } from 'zod';

const Provider = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const Model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,62}$/);
const Models = z
  .array(Model)
  .min(1)
  .max(100)
  .refine((models) => new Set(models).size === models.length);

const BaseUrl = z
  .url()
  .max(250)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      url.protocol === 'https:' &&
      url.href === value &&
      url.username === '' &&
      url.password === '' &&
      !/[?#]/.test(value)
    );
  });

const details = { provider: Provider, baseUrl: BaseUrl, models: Models };

const ApiKey = z
  .string()
  .regex(/^[!-~]{8,4096}$/)
  .meta({ writeOnly: true, format: 'password' });

export const ProviderConnectionInput = z.strictObject({ ...details, apiKey: ApiKey });
export type ProviderConnectionInput = z.infer<typeof ProviderConnectionInput>;

export const ProviderConnection = z.strictObject({
  ...details,
  id: z.uuid(),
  enabled: z.boolean(),
  keyLastFour: z.string().length(4),
  keyFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ProviderConnection = z.infer<typeof ProviderConnection>;

export const ProviderConnectionList = z.array(ProviderConnection);
export const ProviderConnectionTest = z.strictObject({ ok: z.boolean() });
export const ProviderConnectionEnabled = z.strictObject({ enabled: z.boolean() });
export const ProviderConnectionParams = z.strictObject({ connectionId: z.uuid() });

/** A replacement key for a connection (REQ-412); write-only like the first one. */
export const ProviderKeyInput = z.strictObject({ apiKey: ApiKey });
export type ProviderKeyInput = z.infer<typeof ProviderKeyInput>;
export const ProviderKeyParams = z.strictObject({ connectionId: z.uuid(), keyId: z.uuid() });

const Timestamp = z.iso.datetime({ offset: true });
export const ProviderKey = z.strictObject({
  id: z.uuid(),
  state: z.enum(['current', 'previous', 'revoked']),
  keyLastFour: z.string().length(4),
  keyFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: Timestamp,
  revokedAt: Timestamp.nullable(),
  lastError: z.enum(['auth_failed', 'probe_failed']).nullable(),
  lastErrorAt: Timestamp.nullable(),
});
export type ProviderKey = z.infer<typeof ProviderKey>;
export const ProviderKeyList = z.strictObject({
  connectionId: z.uuid(),
  keys: z.array(ProviderKey).max(50),
});
export type ProviderKeyList = z.infer<typeof ProviderKeyList>;

const ModelPrice = z.strictObject({
  inputPerMillion: z.int().positive().max(1_000_000_000),
  outputPerMillion: z.int().positive().max(1_000_000_000),
});

export const ProviderAllowlist = z
  .array(
    z.strictObject({
      provider: Provider,
      baseUrl: BaseUrl,
      // OpenAI-compatible unless the operator says the base URL speaks the Messages API (REQ-413).
      api: z.enum(['openai', 'anthropic']).optional(),
      prices: z.record(Model, ModelPrice).refine((prices) => Object.keys(prices).length > 0),
    }),
  )
  .min(1);
export type ProviderAllowlist = z.infer<typeof ProviderAllowlist>;

export const ProviderConnectionSelector = z.tuple([z.uuid(), Model]);
