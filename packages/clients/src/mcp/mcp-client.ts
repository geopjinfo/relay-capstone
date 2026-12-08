import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { UpstreamError } from '@relay/engine';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { transportError } from '../http/exchange.js';

/** Where an mcp connection points, and the Authorization value it sends (REQ-470). */
export interface McpServer {
  readonly url: string;
  /** The connection's whole `Authorization` value; absent for a server that takes none. */
  readonly authorization?: string | undefined;
}

export interface McpCallOptions {
  /** The whole exchange, negotiation included, ends by then (HTTP_TIMEOUT_MS). */
  readonly timeoutMs: number;
  /** Each HTTP answer stops being read past this, and the call fails (UPSTREAM_MAX_RESPONSE_BYTES). */
  readonly maxResponseBytes: number;
  /** Aborted on lease loss or shutdown. */
  readonly signal: AbortSignal;
  /** The SSRF-guarded agent in production; a MockAgent or plain agent in tests. */
  readonly dispatcher?: Dispatcher | undefined;
}

/** One tool a server lists: its name, what it says it does and its arguments' schema. */
export interface McpToolInfo {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/** A tool's answer. `isError` is the tool's own failure, which the caller decides what to do with. */
export interface McpToolResult {
  readonly isError: boolean;
  readonly content: unknown;
  readonly structuredContent?: unknown;
}

const CLIENT_INFO = { name: 'relay', version: '2' };
/** The most tools a listing may hold; a server past it is refused, not cut. */
export const MCP_LIST_MAX = 1_000;
const MESSAGE_MAX = 200;
// A listing past this many pages is refused rather than held in memory page after page.
const LIST_MAX_PAGES = 10;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Printable and short: a server's error text is untrusted and could echo anything. */
function printable(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, MESSAGE_MAX);
}

/** Why the exchange's latest JSON-RPC request failed below the SDK, if it did. */
interface Seen {
  failure: UpstreamError | null;
  /** Our own deadline or abort, which mcpError names from the signals. */
  readonly aborted: () => boolean;
}

/** Whether a JSON-RPC body is a request (a method and an id), not a notification or a reply. */
function isRequestBody(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) && 'id' in parsed && 'method' in parsed;
  } catch {
    return false;
  }
}

/** The first failure wins: what follows it (a cancel notice at the deadline, say) is its echo. */
function note(seen: Seen, failure: UpstreamError): void {
  seen.failure ??= failure;
}

const tooLarge = (): UpstreamError =>
  new UpstreamError('response_too_large', 'permanent', 'MCP server answer past the size cap');

/** Rebuilds undici's answer as the fetch Response the SDK reads, counting bytes as it reads. */
function cappedResponse(
  res: Awaited<ReturnType<typeof undiciFetch>>,
  max: number,
  seen: Seen,
): Response {
  const headers = Object.fromEntries(res.headers.entries());
  const declared = Number(headers['content-length']);
  if (Number.isFinite(declared) && declared > max) {
    note(seen, tooLarge());
    void res.body?.cancel();
    // A body that fails on first read, so the SDK ends this request now instead of at the deadline.
    const refused = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('response past the size cap'));
      },
    });
    return new Response(refused, { status: res.status, headers });
  }
  const source = res.body;
  const init = { status: res.status, statusText: res.statusText, headers };
  if (source === null) return new Response(null, init);
  const chunks = source[Symbol.asyncIterator]();
  let total = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: IteratorResult<unknown>;
      try {
        next = await chunks.next();
      } catch (err) {
        // Dropped mid-answer: the same server may answer whole next time. Our own abort (the
        // deadline, a lost lease) is told apart by mcpError from the signals instead.
        if (!seen.aborted())
          note(
            seen,
            new UpstreamError(
              'upstream_network',
              'transient',
              'MCP server connection dropped mid-answer',
              {
                cause: err,
              },
            ),
          );
        controller.error(err);
        return;
      }
      if (next.done === true) {
        controller.close();
        return;
      }
      const chunk: unknown = next.value;
      if (!(chunk instanceof Uint8Array)) {
        controller.error(new TypeError('MCP answer chunk is not bytes'));
        return;
      }
      total += chunk.byteLength;
      if (total > max) {
        note(seen, tooLarge());
        await chunks.return?.();
        controller.error(new Error('response past the size cap'));
        return;
      }
      controller.enqueue(chunk);
    },
    async cancel() {
      await chunks.return?.();
    },
  });
  return new Response(body, init);
}

/**
 * Opens a client on the server for one operation and closes it after, so nothing is kept between
 * steps. Every request goes through undici on the given dispatcher with one deadline, redirects
 * fail, and each answer is read under the byte cap. Failures throw UpstreamError: a timeout, 429,
 * 5xx or lost connection is transient; a refused destination, other HTTP status, answer past the
 * cap or protocol error is permanent. Messages never carry what was sent or the credential.
 */
async function withClient<T>(
  server: McpServer,
  opts: McpCallOptions,
  use: (client: Client, request: { signal: AbortSignal; timeout: number }) => Promise<T>,
): Promise<T> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout]);
  const seen: Seen = { failure: null, aborted: () => signal.aborted };
  const fetchVia = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    // The SDK sends JSON-RPC as a string body; anything else is a bug here, not a request.
    const body = init?.body;
    if (body != null && typeof body !== 'string')
      throw new TypeError('MCP request body is not a string');
    const method = init?.method ?? 'GET';
    // Only a POST carries a request; the optional GET stream may be refused (405) at no cost.
    const tracked = method === 'POST';
    // Each request starts clean, so a probe the server refused can't speak for a later failure;
    // a notification doesn't, since a cancel notice follows the very failure it would hide.
    if (tracked && body != null && isRequestBody(body)) seen.failure = null;
    let res: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      res = await undiciFetch(url, {
        method,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        ...(body == null ? {} : { body }),
        // Seen, never followed: a redirect could carry the token to another host.
        redirect: 'manual',
        signal: init?.signal == null ? signal : AbortSignal.any([init.signal, signal]),
        ...(opts.dispatcher === undefined ? {} : { dispatcher: opts.dispatcher }),
      });
    } catch (err) {
      const failed = transportError(err, timeout, opts.signal);
      if (tracked) note(seen, failed);
      throw failed;
    }
    const status = res.status;
    if (status >= 300 && status < 400) {
      await res.body?.cancel();
      const failed = httpFailure(status);
      if (tracked) note(seen, failed);
      throw failed;
    }
    if (tracked && (status < 200 || status >= 300)) note(seen, httpFailure(status));
    return cappedResponse(
      res,
      opts.maxResponseBytes,
      tracked ? seen : { failure: null, aborted: () => signal.aborted },
    );
  };
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: fetchVia,
    requestInit: {
      redirect: 'error',
      headers: server.authorization === undefined ? {} : { Authorization: server.authorization },
    },
  });
  const client = new Client(CLIENT_INFO, {
    versionNegotiation: { mode: 'auto' },
    listMaxPages: LIST_MAX_PAGES,
  });
  try {
    await client.connect(transport, { signal, timeout: opts.timeoutMs });
    return await use(client, { signal, timeout: opts.timeoutMs });
  } catch (err) {
    throw mcpError(err, seen, timeout, opts.signal);
  } finally {
    // A 2025-11-25 server keeps a session until told; the DELETE runs under the same deadline.
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

/** An HTTP answer that ends the exchange: 429 and 5xx may pass, anything else won't. */
function httpFailure(status: number): UpstreamError {
  const transient = status === 429 || status >= 500;
  return new UpstreamError(
    'upstream_http',
    transient ? 'transient' : 'permanent',
    `MCP server answered HTTP ${String(status)}`,
    { status },
  );
}

function upstreamIn(err: unknown): UpstreamError | undefined {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if (e instanceof UpstreamError) return e;
  }
  return undefined;
}

/**
 * What a failed exchange is: our own failure from the request that broke it when there is one,
 * else a timeout or abort, else a protocol failure, which the same server will repeat.
 */
function mcpError(
  err: unknown,
  seen: Seen,
  timeout: AbortSignal,
  signal: AbortSignal,
): UpstreamError {
  const own = upstreamIn(err) ?? seen.failure;
  if (own !== null) return own;
  if (timeout.aborted || (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout))
    return new UpstreamError('upstream_timeout', 'transient', 'MCP server call timed out', {
      cause: err,
    });
  if (signal.aborted)
    return new UpstreamError('upstream_timeout', 'transient', 'MCP server call aborted', {
      cause: err,
    });
  if (err instanceof SdkError && err.code === SdkErrorCode.ConnectionClosed)
    return new UpstreamError('upstream_network', 'transient', 'MCP server closed the connection', {
      cause: err,
    });
  if (err instanceof ProtocolError)
    return new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      `MCP server error ${String(err.code)}: ${printable(err.message)}`,
      { cause: err },
    );
  // A content type, body or result shape the SDK can't use: the same server answers the same way.
  const detail = err instanceof Error ? printable(err.message) : '';
  return new UpstreamError(
    'upstream_invalid_response',
    'permanent',
    `MCP server answer unusable${detail === '' ? '' : `: ${detail}`}`,
    { cause: err },
  );
}

async function listedTools(client: Client, request: { signal: AbortSignal; timeout: number }) {
  const listed = await client.listTools(undefined, request);
  if (listed.tools.length > MCP_LIST_MAX)
    throw new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      `MCP server lists more than ${String(MCP_LIST_MAX)} tools`,
    );
  return listed.tools;
}

async function invoke(
  client: Client,
  request: { signal: AbortSignal; timeout: number },
  name: string,
  args: Readonly<Record<string, unknown>>,
  meta: Readonly<Record<string, string>>,
): Promise<McpToolResult> {
  const result: unknown = await client.callTool(
    {
      name,
      arguments: { ...args },
      ...(Object.keys(meta).length === 0 ? {} : { _meta: { ...meta } }),
    },
    request,
  );
  if (!isRecord(result))
    throw new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      'MCP tool answer is not an object',
    );
  return {
    isError: result['isError'] === true,
    content: result['content'] ?? null,
    ...(result['structuredContent'] === undefined
      ? {}
      : { structuredContent: result['structuredContent'] }),
  };
}

/** The server's tools, every page, as it lists them now. */
export function listMcpTools(server: McpServer, opts: McpCallOptions): Promise<McpToolInfo[]> {
  return withClient(server, opts, async (client, request) =>
    (await listedTools(client, request)).map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema,
    })),
  );
}

/**
 * Calls one tool. `meta` goes in the request's `_meta` (the step's key, so a server that dedupes
 * can). A result the tool marks `isError` comes back, not thrown.
 */
export function callMcpTool(
  server: McpServer,
  name: string,
  args: Readonly<Record<string, unknown>>,
  opts: McpCallOptions,
  meta: Readonly<Record<string, string>> = {},
): Promise<McpToolResult> {
  return withClient(server, opts, (client, request) => invoke(client, request, name, args, meta));
}

/**
 * Lists the server's tools and calls `name` only if the listing still holds it, in one exchange
 * (REQ-470): a tool the server removed or renamed since the admin allowed it fails closed,
 * permanently, before anything is called.
 */
export function callListedMcpTool(
  server: McpServer,
  name: string,
  args: Readonly<Record<string, unknown>>,
  opts: McpCallOptions,
  meta: Readonly<Record<string, string>> = {},
): Promise<McpToolResult> {
  return withClient(server, opts, async (client, request) => {
    const tools = await listedTools(client, request);
    if (!tools.some((t) => t.name === name))
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        `MCP server no longer lists the tool ${name}`,
      );
    return invoke(client, request, name, args, meta);
  });
}
