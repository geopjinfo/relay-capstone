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

/** Where a provider keeps data, as the operator vouches for it in the allowlist (REQ-420). */
export const DATA_REGIONS = ['eu', 'us', 'global'] as const;
export const DataRegion = z.enum(DATA_REGIONS);
export type DataRegion = z.infer<typeof DataRegion>;

/**
 * A connection's data controls, derived from its allowlist entry, never set by a workspace
 * (REQ-420). Null region: the operator didn't say. `dataCollection: 'deny'` only where the
 * provider takes that instruction on every call (OpenRouter's pin).
 */
export const DataControls = z.strictObject({
  region: DataRegion.nullable(),
  zeroRetention: z.boolean(),
  dataCollection: z.literal('deny').nullable(),
});
export type DataControls = z.infer<typeof DataControls>;

export const ProviderConnection = z.strictObject({
  ...details,
  id: z.uuid(),
  enabled: z.boolean(),
  keyLastFour: z.string().length(4),
  keyFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  dataControls: DataControls.optional(),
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

const Rate = z.number().min(0).max(1);
const Ms = z.int().min(0);
/** One connection's breaker and its last calls, as the gateway saw them (REQ-421). */
export const ProviderConnectionHealth = z.strictObject({
  connectionId: z.uuid(),
  state: z.enum(['closed', 'open', 'half_open']),
  consecutiveFailures: z.int().min(0),
  retryInMs: Ms.nullable(),
  window: z.strictObject({
    calls: z.int().min(0),
    failures: z.int().min(0),
    errorRate: Rate.nullable(),
    p50Ms: Ms.nullable(),
    p95Ms: Ms.nullable(),
  }),
});
export type ProviderConnectionHealth = z.infer<typeof ProviderConnectionHealth>;
export const ProviderConnectionHealthList = z.strictObject({
  breaker: z.boolean(),
  windowMs: z.int().positive(),
  connections: z.array(ProviderConnectionHealth).max(10_000),
});
export type ProviderConnectionHealthList = z.infer<typeof ProviderConnectionHealthList>;

const ModelPrice = z.strictObject({
  inputPerMillion: z.int().positive().max(1_000_000_000),
  outputPerMillion: z.int().positive().max(1_000_000_000),
  // What the model can do, as the operator vouches for it (REQ-414); unset means no.
  structuredOutput: z.boolean().optional(),
  contextTokens: z.int().positive().max(100_000_000).optional(),
});

// OpenRouter's provider routing object, sent as `provider` on every call (REQ-288, REQ-414).
const OpenRouterRouting = z.strictObject({
  only: z.array(z.string().min(1).max(100)).min(1).max(20),
  order: z.array(z.string().min(1).max(100)).min(1).max(20).optional(),
  ignore: z.array(z.string().min(1).max(100)).max(20).optional(),
  allow_fallbacks: z.literal(false),
  require_parameters: z.boolean().optional(),
  data_collection: z.literal('deny'),
  zdr: z.boolean().optional(),
});

// A trailing dot names the same host to DNS, so it must not slip past the pin.
const isOpenRouter = (baseUrl: string) =>
  URL.parse(baseUrl)?.hostname.replace(/\.$/, '') === 'openrouter.ai';

export const ProviderAllowlist = z
  .array(
    z
      .strictObject({
        provider: Provider,
        baseUrl: BaseUrl,
        // OpenAI-compatible unless the operator says the base URL speaks the Messages API (REQ-413).
        api: z.enum(['openai', 'anthropic']).optional(),
        prices: z.record(Model, ModelPrice).refine((prices) => Object.keys(prices).length > 0),
        routing: OpenRouterRouting.optional(),
        // The operator's word on where the provider keeps data and whether it keeps it (REQ-420).
        dataControls: z
          .strictObject({ region: DataRegion.optional(), zeroRetention: z.boolean().optional() })
          .optional(),
      })
      // OpenRouter keeps the provider pin (only, no fallbacks, no data collection) on every
      // call, and no other base URL may carry one, since only OpenRouter reads it.
      .refine((entry) => isOpenRouter(entry.baseUrl) === (entry.routing !== undefined), {
        path: ['routing'],
        error: 'routing is required for openrouter.ai and allowed nowhere else',
      })
      .refine((entry) => entry.routing === undefined || entry.api !== 'anthropic', {
        path: ['api'],
        error: 'routing needs the openai api',
      })
      // OpenRouter's retention comes from its pin (`zdr`), which it enforces on every call.
      .refine(
        (entry) => entry.routing === undefined || entry.dataControls?.zeroRetention === undefined,
        { path: ['dataControls', 'zeroRetention'], error: 'set zdr in routing for openrouter.ai' },
      ),
  )
  .min(1);
export type ProviderAllowlist = z.infer<typeof ProviderAllowlist>;

export const ProviderModel = z.strictObject({
  model: Model,
  structuredOutput: z.boolean(),
  contextTokens: z.int().positive().max(100_000_000).nullable(),
  inputPerMillion: z.int().positive(),
  outputPerMillion: z.int().positive(),
});
export type ProviderModel = z.infer<typeof ProviderModel>;
export const ProviderModelList = z.strictObject({
  connectionId: z.uuid(),
  models: z.array(ProviderModel).max(100),
  dataControls: DataControls.optional(),
});
export type ProviderModelList = z.infer<typeof ProviderModelList>;

export const ProviderConnectionSelector = z.tuple([z.uuid(), Model]);
