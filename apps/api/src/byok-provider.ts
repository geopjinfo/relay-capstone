import { OpenAiCompatibleProvider } from '@relay/clients';
import type { LoadedCatalogs } from '@relay/engine';
import type { ByokConfig } from './config.js';
import { createWindowLimiter } from './lib/hourly-limiter.js';
import { createByokService, type ByokService } from './services/byok-service.js';
import { bindByokCompile } from './services/compile-binding.js';

// Prism-lite's byok passthrough header (D-1970): the caller's key for this one upstream call.
const GATEWAY_PROVIDER_KEY_HEADER = 'x-prism-provider-key';
// A compiled workflow or a chat answer; 1 MiB is far above either and bounds a runaway.
const BYOK_MAX_RESPONSE_BYTES = 1_048_576;
const HOUR_MS = 3_600_000;

/**
 * The add-ons on the caller's own key (REQ-653, D-1972). The api holds only the gateway's byok
 * key; each call builds a provider that carries the caller's key in one header and is dropped.
 */
export function byokServiceFor(config: ByokConfig, catalogs: LoadedCatalogs): ByokService {
  return createByokService({
    settings: {
      models: config.models,
      callsPerHour: config.callsPerHour,
      concurrency: config.concurrency,
      timeoutMs: config.timeoutMs,
      chatMaxTokens: Math.min(config.maxTokens, 1_024),
    },
    providerFor: (providerKey) =>
      new OpenAiCompatibleProvider({
        baseUrl: config.gatewayUrl,
        apiKey: config.gatewayKey,
        maxResponseBytes: BYOK_MAX_RESPONSE_BYTES,
        extraHeaders: { [GATEWAY_PROVIDER_KEY_HEADER]: providerKey },
      }),
    compile: bindByokCompile(catalogs, {
      maxTokens: config.maxTokens,
      timeoutMs: config.timeoutMs,
    }),
    limiter: createWindowLimiter({ limit: config.callsPerHour, windowMs: HOUR_MS }),
  });
}
