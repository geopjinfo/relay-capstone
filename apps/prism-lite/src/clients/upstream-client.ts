import type { Upstream, UpstreamCall, UpstreamResult } from '../services/ports.js';

export interface UpstreamClientConfig {
  /** Base URL per provider name, each ending in /v1. */
  readonly baseUrls: Readonly<Record<string, string>>;
  readonly apiKey: string;
  readonly maxResponseBytes: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The body as text, or undefined once it passes `max` bytes; it stops reading there. */
async function readBounded(res: Response, max: number): Promise<string | undefined> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/** Token counts only when both are whole and non-negative; anything else is no usage. */
function usageOf(
  body: Record<string, unknown>,
): { prompt: number; completion: number } | undefined {
  const usage = isRecord(body.usage) ? body.usage : undefined;
  const prompt = count(usage?.prompt_tokens);
  const completion = count(usage?.completion_tokens);
  return prompt === undefined || completion === undefined ? undefined : { prompt, completion };
}

/** One OpenAI-compatible call per target, no retries: Relay owns those (REQ-128). */
export function createUpstreamClient(config: UpstreamClientConfig): Upstream {
  return {
    async call(req: UpstreamCall): Promise<UpstreamResult> {
      const base = config.baseUrls[req.target.provider];
      if (base === undefined) {
        return { kind: 'failed', failure: 'rejected', status: 0, message: 'unknown provider' };
      }
      // Built outside the try: a bad timeout is a bug to surface, not an upstream outage.
      const signal = AbortSignal.timeout(Math.max(1, Math.floor(req.timeoutMs)));
      let res: Response;
      let text: string | undefined;
      try {
        res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({ ...req.body, model: req.target.model }),
          signal,
          // A provider never redirects a completion; following one would carry the key elsewhere
          // (REQ-276, ASVS 15.3.2). A redirect fails the call as unavailable.
          redirect: 'error',
        });
        // The same signal bounds the body, so a provider that stalls mid-reply still times out.
        text = await readBounded(res, config.maxResponseBytes);
      } catch (err) {
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        return {
          kind: 'failed',
          failure: timedOut ? 'timeout' : 'unavailable',
          status: 0,
          message: timedOut ? 'upstream timed out' : 'upstream unreachable',
        };
      }
      if (text === undefined) {
        return { kind: 'failed', failure: 'unavailable', status: res.status, message: 'too large' };
      }
      if (res.status === 429) {
        return { kind: 'failed', failure: 'rate_limited', status: 429, message: 'rate limited' };
      }
      // A provider-side timeout: the next target may answer, as Relay treats 408 (REQ-054).
      if (res.status === 408) {
        return { kind: 'failed', failure: 'timeout', status: 408, message: 'upstream timed out' };
      }
      if (res.status >= 500) {
        return {
          kind: 'failed',
          failure: 'unavailable',
          status: res.status,
          message: 'upstream error',
        };
      }
      if (!res.ok) {
        return {
          kind: 'failed',
          failure: 'rejected',
          status: res.status,
          message: 'upstream refused',
        };
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { kind: 'failed', failure: 'unavailable', status: res.status, message: 'not JSON' };
      }
      if (!isRecord(body)) {
        return {
          kind: 'failed',
          failure: 'unavailable',
          status: res.status,
          message: 'not an object',
        };
      }
      return { kind: 'ok', body, usage: usageOf(body) };
    },
  };
}
