import type { Target } from '../domain/aliases.js';
import type { ProviderApi, Upstream, UpstreamCall, UpstreamResult } from '../domain/ports.js';
import type { ProviderAllowlist } from '../provider-connection-dependencies.js';

/** The one virtual key that may send a caller's own provider key (REQ-653). */
export const BYOK_KEY_ID = 'byok';

/**
 * The byok key's only listed model: no alias or route has this name, so the key reaches nothing
 * but the byok allowlist (the database wants at least one entry).
 */
export const BYOK_ONLY = '@byok';

/** The header that carries the caller's own provider key, for one call only. */
export const PROVIDER_KEY_HEADER = 'x-prism-provider-key';

// Printable ASCII with no spaces, which every provider key we allow is; the bounds stop a
// header from smuggling a body's worth of text into the upstream call.
const PROVIDER_KEY = /^[\x21-\x7e]{8,512}$/;

/** Whether a header value can be a provider key at all; the value itself is never echoed. */
export function plausibleProviderKey(value: string): boolean {
  return PROVIDER_KEY.test(value);
}

export interface ByokLeg {
  readonly target: Target;
  readonly upstream: Upstream;
  readonly structuredOutput: boolean;
}

export interface ByokTargets {
  /**
   * `provider/model` from the allowlist, called with the caller's key. Undefined when the
   * allowlist doesn't name it, so the caller can't point the gateway anywhere else.
   */
  resolve(selector: string, providerKey: string): ByokLeg | undefined;
  /** What a caller may ask for, as `provider/model`, sorted. */
  readonly models: readonly string[];
}

export function createByokTargets(deps: {
  readonly allowlist: ProviderAllowlist;
  readonly complete: (
    baseUrl: string,
    apiKey: string,
    request: UpstreamCall,
    api: ProviderApi,
  ) => Promise<UpstreamResult>;
}): ByokTargets {
  const models = deps.allowlist
    .flatMap((entry) => Object.keys(entry.prices).map((m) => `${entry.provider}/${m}`))
    .sort();
  return {
    models,
    resolve(selector, providerKey) {
      const slash = selector.indexOf('/');
      if (slash <= 0) return undefined;
      const provider = selector.slice(0, slash);
      const model = selector.slice(slash + 1);
      const entry = deps.allowlist.find((e) => e.provider === provider);
      if (entry === undefined || !Object.hasOwn(entry.prices, model)) return undefined;
      const price = entry.prices[model];
      if (price === undefined) return undefined;
      const target: Target = {
        provider,
        vendor: provider,
        model,
        price: {
          inputPerMillion: BigInt(price.inputPerMillion),
          outputPerMillion: BigInt(price.outputPerMillion),
        },
      };
      const api: ProviderApi = entry.api ?? 'openai';
      const routing = entry.routing;
      return {
        target,
        structuredOutput: price.structuredOutput === true,
        // The key lives in this closure for the one call and nowhere else.
        upstream: {
          call: (request) =>
            deps.complete(
              entry.baseUrl,
              providerKey,
              routing === undefined
                ? request
                : { ...request, body: { ...request.body, provider: routing } },
              api,
            ),
        },
      };
    },
  };
}
