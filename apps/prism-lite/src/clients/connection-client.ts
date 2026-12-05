import { z } from 'zod';
import { createSsrfGuardedAgent, exchange } from '../provider-connection-dependencies.js';
import type { UpstreamCall, UpstreamResult } from '../services/ports.js';
import { interpretCompletion } from './upstream-client.js';

const ModelList = z.object({ data: z.array(z.object({ id: z.string() })) });
const modelEndpoint = (baseUrl: string, path: string) => `${baseUrl.replace(/\/$/, '')}/${path}`;
// The API admin proxy times out after five seconds by default.
const MAX_PROBE_TIMEOUT_MS = 3_000;

export function createConnectionClient(options: {
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}) {
  const dispatcher = createSsrfGuardedAgent({ allow: [] });
  const request = (req: Parameters<typeof exchange>[0], timeoutMs: number) =>
    exchange(req, {
      dispatcher,
      timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      signal: new AbortController().signal,
    });

  return {
    async probe(baseUrl: string, apiKey: string, models: readonly string[]): Promise<boolean> {
      try {
        const response = await request(
          {
            method: 'GET',
            url: modelEndpoint(baseUrl, 'models'),
            headers: { authorization: `Bearer ${apiKey}` },
          },
          Math.min(options.timeoutMs, MAX_PROBE_TIMEOUT_MS),
        );
        if (response.status !== 200 || response.tooLarge || response.unparsedJson) return false;
        const list = ModelList.safeParse(response.body);
        if (!list.success) return false;
        const served = new Set(list.data.data.map((model) => model.id));
        return models.every((model) => served.has(model));
      } catch {
        return false;
      }
    },
    async complete(baseUrl: string, apiKey: string, req: UpstreamCall): Promise<UpstreamResult> {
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
        if (result.kind === 'ok' && JSON.stringify(result.body).includes(escapedKey)) {
          return {
            kind: 'failed',
            failure: 'unavailable',
            status: response.status,
            message: 'unsafe upstream response',
          };
        }
        return result;
      } catch (err) {
        const timedOut = err instanceof Error && 'code' in err && err.code === 'upstream_timeout';
        return {
          kind: 'failed',
          failure: timedOut ? 'timeout' : 'unavailable',
          status: 0,
          message: timedOut ? 'upstream timed out' : 'upstream unreachable',
        };
      }
    },
    close: () => dispatcher.close(),
  };
}
