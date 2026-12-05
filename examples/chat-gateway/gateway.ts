import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

// A chat backend in front of Relay (REQ-624). The widget posts what the customer typed; this
// service normalizes it into the workflow's input shape, finds the hook through discovery, and
// forwards it. Start it with run.ts; see README.md.

/** What the chat widget sends. */
export interface ChatMessage {
  readonly session_id: string;
  readonly text: string;
}

/** What wf_chat_intake's usage.input_schema accepts: no other keys. */
export interface ChatInput {
  readonly session_id: string;
  readonly text?: string;
  readonly order_id?: string;
}

const ORDER_ID = /\bord_[0-9]{3,12}\b/i;
const MAX_TEXT = 2000;

/**
 * The integration side of deterministic routing: trim and cap the text, and pull out an order
 * id when the customer typed one, so the workflow can route on the field instead of parsing
 * prose. An empty message keeps no `text`, so it takes the workflow's default route.
 */
export function normalize(message: ChatMessage): ChatInput {
  const text = message.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  const order = ORDER_ID.exec(text)?.[0].toLowerCase();
  return {
    session_id: message.session_id,
    ...(text === '' ? {} : { text }),
    ...(order === undefined ? {} : { order_id: order }),
  };
}

/** A Standard Webhooks signature (REQ-224): `v1,` + base64 HMAC-SHA256 of `id.timestamp.body`. */
export function sign(secret: string, id: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

export interface GatewayConfig {
  /** Relay's api origin, such as http://localhost:8080. */
  readonly relayUrl: string;
  /** A token or API key with workflows:read, for discovery. */
  readonly token: string;
  readonly workflowId: string;
  /** The workflow's X-Relay-Secret. */
  readonly hookSecret: string;
  /** The workflow's signing secret (whsec_...), when its trigger names one; enables safe retries. */
  readonly signingSecret?: string;
  readonly fetch?: typeof fetch;
  /** Waits between retries; tests pass one that doesn't wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** What the widget gets back. */
export type ForwardResult =
  | { readonly status: 202; readonly runId: string; readonly replayed: boolean }
  | { readonly status: 400; readonly reason: string }
  | {
      readonly status: 502;
      readonly reason: string;
      /** The hook answered 404, so the cached path is stale and discovery should run again. */
      readonly stale?: true;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Finds the hook path through `GET /catalog/workflows` (REQ-621), so the gateway follows the
 * serving version instead of a hard-coded URL, and refuses a workflow that takes no webhook.
 */
export async function discoverHook(config: GatewayConfig): Promise<string> {
  const doFetch = config.fetch ?? fetch;
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const query: string = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    const res = await doFetch(`${config.relayUrl}/catalog/workflows${query}`, {
      headers: { authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`discovery answered ${String(res.status)}`);
    const page = await readJson(res);
    const items = isRecord(page) && Array.isArray(page['workflows']) ? page['workflows'] : [];
    for (const item of items) {
      if (!isRecord(item) || item['id'] !== config.workflowId) continue;
      const trigger = item['trigger'];
      const path = isRecord(trigger) ? trigger['path'] : null;
      if (!isRecord(trigger) || trigger['type'] !== 'webhook' || typeof path !== 'string') {
        throw new Error(`${config.workflowId} is not started by a webhook`);
      }
      return path;
    }
    const next = isRecord(page) ? page['next_cursor'] : null;
    cursor = typeof next === 'string' ? next : null;
    // A cursor the api already gave would page forever, and every message waits on this lookup.
    if (cursor !== null && seen.has(cursor)) throw new Error('discovery repeated a cursor');
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  throw new Error(`${config.workflowId} is not published`);
}

/**
 * Forwards one normalized message. A 422 `input_invalid` (REQ-622) is the caller's fault and is
 * never retried. With a signing secret the same `webhook-id` is sent on every attempt, so a
 * retry after a timeout replays the first run instead of starting a second (REQ-224 dedupe);
 * without one, a lost answer could mean a run started, so nothing is retried.
 */
export async function forward(
  config: GatewayConfig,
  hookPath: string,
  input: ChatInput,
): Promise<ForwardResult> {
  const doFetch = config.fetch ?? fetch;
  const sleep = config.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const body = JSON.stringify(input);
  const id = `msg_${randomUUID()}`;
  const attempts = config.signingSecret === undefined ? 1 : 3;
  let last = 'no attempt made';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-relay-secret': config.hookSecret,
    };
    if (config.signingSecret !== undefined) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers['webhook-id'] = id;
      headers['webhook-timestamp'] = timestamp;
      headers['webhook-signature'] = sign(config.signingSecret, id, timestamp, body);
    }
    let res: Response;
    try {
      res = await doFetch(`${config.relayUrl}${hookPath}`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
      if (attempt < attempts) await sleep(250 * 2 ** attempt);
      continue;
    }
    const payload = await readJson(res);
    if (res.status === 202 && isRecord(payload) && typeof payload['run_id'] === 'string') {
      return {
        status: 202,
        runId: payload['run_id'],
        replayed: res.headers.get('idempotent-replayed') === 'true',
      };
    }
    const error = isRecord(payload) && isRecord(payload['error']) ? payload['error'] : {};
    const message = typeof error['message'] === 'string' ? error['message'] : res.statusText;
    if (res.status === 422 && error['code'] === 'input_invalid') {
      return { status: 400, reason: message };
    }
    last = `${String(res.status)} ${message}`;
    if (res.status === 404) return { status: 502, reason: last, stale: true };
    // 429 and 5xx are worth another try; any other answer won't change on a retry.
    if (res.status !== 429 && res.status < 500) break;
    if (attempt < attempts) await sleep(250 * 2 ** attempt);
  }
  return { status: 502, reason: last };
}

/** The widget body, or null as soon as it passes 16 KiB, so a 413 goes out without reading on. */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 16 * 1024) {
        chunks.push(chunk);
        return;
      }
      req.pause();
      resolve(null);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function parseMessage(raw: string): ChatMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { session_id: session, text } = value;
  if (typeof session !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(session)) return null;
  if (typeof text !== 'string') return null;
  return { session_id: session, text };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export interface RunningGateway {
  /** Where the widget posts, such as http://localhost:8090/chat. */
  readonly url: string;
  stop(): Promise<void>;
}

/** The widget-facing server: `POST /chat` with `{session_id, text}`. Port 0 picks a free one. */
export function startGateway(config: GatewayConfig, port: number): Promise<RunningGateway> {
  let hook: Promise<string> | null = null;
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/chat') {
      send(res, 404, { error: 'POST /chat only' });
      return;
    }
    void (async () => {
      const raw = await readBody(req);
      if (raw === null) {
        // Close once the 413 is out, so an oversized sender can't keep the socket streaming.
        res.setHeader('connection', 'close');
        res.on('finish', () => req.destroy());
        send(res, 413, { error: 'message too large' });
        return;
      }
      const message = parseMessage(raw);
      if (message === null) {
        send(res, 400, { error: 'send {"session_id": "...", "text": "..."}' });
        return;
      }
      // Discovered once, and again after a failure, so a newly published workflow is picked up.
      hook ??= discoverHook(config);
      let path: string;
      try {
        path = await hook;
      } catch (err) {
        hook = null;
        // Relay's answers stay in the gateway's log; the widget is untrusted and gets a plain error.
        console.error('chat gateway: discovery failed:', err instanceof Error ? err.message : err);
        send(res, 502, { error: 'chat is unavailable, try again later' });
        return;
      }
      const result = await forward(config, path, normalize(message));
      if (result.status === 202) {
        send(res, 202, { run_id: result.runId, replayed: result.replayed });
      } else if (result.status === 400) {
        send(res, 400, { error: result.reason });
      } else {
        // A 404 means the workflow moved or was unpublished; look it up again on the next message.
        if (result.stale === true) hook = null;
        console.error('chat gateway: forward failed:', result.reason);
        send(res, 502, { error: 'chat is unavailable, try again later' });
      }
    })().catch((err: unknown) => {
      console.error('chat gateway:', err instanceof Error ? err.message : err);
      if (!res.headersSent) send(res, 500, { error: 'chat gateway error' });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const bound = typeof address === 'object' && address !== null ? address.port : port;
      resolve({
        url: `http://127.0.0.1:${String(bound)}/chat`,
        stop: () =>
          new Promise<void>((done) => {
            server.close(() => {
              done();
            });
          }),
      });
    });
  });
}
