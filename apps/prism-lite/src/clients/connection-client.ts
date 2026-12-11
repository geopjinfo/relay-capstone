import { z } from 'zod';
import { createSsrfGuardedAgent, exchange } from '../provider-connection-dependencies.js';
import type { ProviderApi, UpstreamCall, UpstreamResult } from '../domain/upstream.js';
import { interpretCompletion } from './upstream-client.js';
import { statusFailure } from './upstream-stream.js';
import {
  ANTHROPIC_VERSION,
  fromMessagesResponse,
  toMessagesRequest,
} from './anthropic-messages.js';

const Completion = z.object({
  error: z.never().optional(),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
});
function unreachable(err: unknown): UpstreamResult {
  const timedOut = err instanceof Error && 'code' in err && err.code === 'upstream_timeout';
  return {
    kind: 'failed',
    failure: timedOut ? 'timeout' : 'unavailable',
    status: 0,
    message: timedOut ? 'upstream timed out' : 'upstream unreachable',
  };
}

// exchange's codes say why without the message, which can quote a host or address. Any other
// code is logged as unknown, so nothing a dependency invents reaches the log.
const PROBE_REASONS = ['destination_blocked', 'upstream_timeout', 'upstream_network'] as const;
type ProbeReason = (typeof PROBE_REASONS)[number] | 'unknown';
function reasonOf(err: unknown): ProbeReason {
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  return PROBE_REASONS.find((r) => r === code) ?? 'unknown';
}

const modelEndpoint = (baseUrl: string, path: string) => `${baseUrl.replace(/\/$/, '')}/${path}`;
// The API admin proxy times out after five seconds by default.
const MAX_PROBE_TIMEOUT_MS = 3_000;

export function createConnectionClient(options: {
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  /** Aborts every call this client makes; the composition root passes one that fires on stop. */
  readonly signal: AbortSignal;
  /** Private `host:port` pairs the guard lets through; only a test provider sets any (REQ-427). */
  readonly allow?: readonly string[];
  /** A failed probe is logged by reason code, never with the key or URL (#464). */
  readonly log: { warn(fields: Record<string, unknown>, msg: string): void };
}) {
  const dispatcher = createSsrfGuardedAgent({ allow: options.allow ?? [] });
  const request = (req: Parameters<typeof exchange>[0], timeoutMs: number) =>
    exchange(req, {
      dispatcher,
      timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      signal: options.signal,
    });

  const failed = (reason: string, api: ProviderApi): false => {
    options.log.warn({ reason, api }, 'provider probe failed');
    return false;
  };
  // Only a status, a size flag or a parse result: never the body, which may echo the key.
  const answerFailure = (response: {
    readonly status: number;
    readonly tooLarge: boolean;
    readonly unparsedJson: boolean;
  }): string | undefined => {
    if (response.status !== 200) return `status_${String(response.status)}`;
    if (response.tooLarge) return 'response_too_large';
    if (response.unparsedJson) return 'unparsed_json';
    return undefined;
  };

  const messagesHeaders = (apiKey: string) => ({
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
  });

  async function probeMessages(baseUrl: string, apiKey: string, model: string) {
    try {
      const response = await request(
        {
          method: 'POST',
          url: modelEndpoint(baseUrl, 'messages'),
          json: { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] },
          headers: messagesHeaders(apiKey),
        },
        Math.min(options.timeoutMs, MAX_PROBE_TIMEOUT_MS),
      );
      const bad = answerFailure(response);
      if (bad !== undefined) return failed(bad, 'anthropic');
      if (fromMessagesResponse(response.body) === undefined) {
        return failed('unexpected_shape', 'anthropic');
      }
      return true;
    } catch (err) {
      return failed(reasonOf(err), 'anthropic');
    }
  }

  async function completeMessages(
    baseUrl: string,
    apiKey: string,
    req: UpstreamCall,
  ): Promise<UpstreamResult> {
    const mapped = toMessagesRequest(req.body, req.target.model);
    // Refused before any call, so no provider sees half a request and nothing is charged.
    if (!mapped.ok)
      return {
        kind: 'failed',
        failure: 'rejected',
        status: 400,
        message: mapped.reason,
        local: true,
      };
    try {
      const response = await request(
        {
          method: 'POST',
          url: modelEndpoint(baseUrl, 'messages'),
          headers: messagesHeaders(apiKey),
          json: mapped.body,
        },
        req.timeoutMs,
      );
      if (response.status >= 300 && response.status < 400) {
        return {
          kind: 'failed',
          failure: 'unavailable',
          status: response.status,
          message: 'upstream redirected',
        };
      }
      const refused = statusFailure(response.status);
      if (refused !== undefined) return refused;
      if (response.tooLarge || response.unparsedJson) {
        return {
          kind: 'failed',
          failure: 'unavailable',
          status: response.status,
          message: 'invalid upstream completion',
        };
      }
      const escapedKey = JSON.stringify(apiKey).slice(1, -1);
      const completion = fromMessagesResponse(response.body);
      // Checked on the joined answer too: a key split across two text blocks only shows there.
      if (
        JSON.stringify(response.body).includes(escapedKey) ||
        (completion !== undefined && JSON.stringify(completion).includes(escapedKey))
      ) {
        return {
          kind: 'failed',
          failure: 'unavailable',
          status: response.status,
          message: 'unsafe upstream response',
        };
      }
      if (completion === undefined) {
        return {
          kind: 'failed',
          failure: 'unavailable',
          status: response.status,
          message: 'invalid upstream completion',
        };
      }
      return interpretCompletion(200, JSON.stringify(completion));
    } catch (err) {
      return unreachable(err);
    }
  }

  return {
    async probe(
      baseUrl: string,
      apiKey: string,
      models: readonly string[],
      api: ProviderApi,
    ): Promise<boolean> {
      const model = models[0];
      if (model === undefined) return failed('no_model', api);
      if (api === 'anthropic') return probeMessages(baseUrl, apiKey, model);
      try {
        const response = await request(
          {
            method: 'POST',
            url: modelEndpoint(baseUrl, 'chat/completions'),
            json: {
              model,
              messages: [{ role: 'user', content: 'ping' }],
              max_tokens: 1,
              stream: false,
            },
            headers: { authorization: `Bearer ${apiKey}` },
          },
          Math.min(options.timeoutMs, MAX_PROBE_TIMEOUT_MS),
        );
        const bad = answerFailure(response);
        if (bad !== undefined) return failed(bad, api);
        if (!Completion.safeParse(response.body).success) return failed('unexpected_shape', api);
        return true;
      } catch (err) {
        return failed(reasonOf(err), api);
      }
    },
    async complete(
      baseUrl: string,
      apiKey: string,
      req: UpstreamCall,
      api: ProviderApi,
    ): Promise<UpstreamResult> {
      if (api === 'anthropic') return completeMessages(baseUrl, apiKey, req);
      try {
        const response = await request(
          {
            method: 'POST',
            url: modelEndpoint(baseUrl, 'chat/completions'),
            headers: { authorization: `Bearer ${apiKey}` },
            json: { ...req.body, model: req.target.model },
          },
          req.timeoutMs,
        );
        if (response.status >= 300 && response.status < 400) {
          return {
            kind: 'failed',
            failure: 'unavailable',
            status: response.status,
            message: 'upstream redirected',
          };
        }
        const text = response.tooLarge
          ? undefined
          : typeof response.body === 'string'
            ? response.body
            : JSON.stringify(response.body);
        const result = interpretCompletion(response.status, text);
        const escapedKey = JSON.stringify(apiKey).slice(1, -1);
        if (result.kind === 'ok') {
          const message = JSON.stringify(result.body).includes(escapedKey)
            ? 'unsafe upstream response'
            : Completion.safeParse(result.body).success
              ? undefined
              : 'invalid upstream completion';
          if (message !== undefined) {
            return { kind: 'failed', failure: 'unavailable', status: response.status, message };
          }
        }
        return result;
      } catch (err) {
        return unreachable(err);
      }
    },
    close: () => dispatcher.close(),
  };
}
