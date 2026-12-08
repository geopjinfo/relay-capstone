import { OpenAiCompatibleProvider } from '@relay/clients';
import type { RouteChat } from '../lib/insight-wording.js';
import { WORDING_MAX_TOKENS } from '../lib/insight-wording.js';
import { secureGatewayAdminUrl, type GatewayAdminSettings } from './gateway-admin-client.js';

/** A short paragraph's answer; anything bigger is refused before it is read. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** A wording call is a nice-to-have on a weekly job, so it gets no more than this. */
const WORDING_TIMEOUT_MS = 30_000;

/**
 * Calls a workspace route on the gateway's chat endpoint (REQ-599 part three, D-1744). The
 * gateway serves chat beside its admin API, so the base is the admin URL's `/v1`, under the same
 * https-or-local rule. The run key goes only in the bearer header.
 */
export function createGatewayRouteChat(s: GatewayAdminSettings): RouteChat {
  const base = new URL('v1', s.adminUrl.endsWith('/') ? s.adminUrl : `${s.adminUrl}/`);
  const provider = new OpenAiCompatibleProvider({
    baseUrl: base.toString(),
    // Every call here is routed, so this key is never sent.
    apiKey: '',
    maxResponseBytes: MAX_RESPONSE_BYTES,
  });
  return {
    async complete({ route, apiKey, messages }) {
      if (!secureGatewayAdminUrl(base, s.trustedLocalOrigin))
        throw new Error('the gateway URL is neither https nor local');
      const res = await provider.complete(
        {
          model: route,
          route: { name: route, apiKey },
          messages,
          temperature: 0,
          maxTokens: WORDING_MAX_TOKENS,
          deadlineMs: Math.min(s.timeoutMs * 3, WORDING_TIMEOUT_MS),
        },
        AbortSignal.timeout(WORDING_TIMEOUT_MS),
      );
      // A cut-off answer may have dropped a figure halfway; the template is the safer read.
      if (res.finishReason === 'length')
        throw new Error('the wording was cut off at its token cap');
      return res.text;
    },
  };
}
